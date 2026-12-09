import { afterEach, describe, expect, it, vi } from 'vitest'

// The sources of the opt-out refresh and previews (server/services/opt-outs/sources.ts): the DNS seam over
// node:dns/promises (NXDOMAIN and NODATA are empty answers, other errors keep their code), domain resolution per family
// with the CNAME chain, and the RIPEstat announced-prefixes source with an injected fetch.

interface FakeResolverState {
  options: unknown
  servers: string[] | null
  answers: Record<string, () => Promise<string[]>>
}
const resolverState: FakeResolverState = { options: null, servers: null, answers: {} }

vi.mock('node:dns/promises', () => ({
  Resolver: class {
    constructor(options: unknown) {
      resolverState.options = options
    }
    setServers(servers: string[]) {
      resolverState.servers = servers
    }
    resolve4(name: string) {
      return (resolverState.answers[`A ${name}`] ?? (async () => []))()
    }
    resolve6(name: string) {
      return (resolverState.answers[`AAAA ${name}`] ?? (async () => []))()
    }
    resolveCname(name: string) {
      return (resolverState.answers[`CNAME ${name}`] ?? (async () => []))()
    }
  },
}))

const { createOptOutDns, createRipeStatSource, forEachLimit, OptOutResolutionFailure, parseAnnouncedPrefixes, resolveDomain } =
  await import('../../../server/services/opt-outs/sources')
type OptOutDns = import('../../../server/services/opt-outs/sources').OptOutDns

function dnsError(code: string): Error {
  return Object.assign(new Error(`query failed: ${code}`), { code })
}

afterEach(() => {
  resolverState.options = null
  resolverState.servers = null
  resolverState.answers = {}
})

describe('createOptOutDns', () => {
  it('uses the configured servers with a timeout and two tries, or the system resolver', () => {
    createOptOutDns(['192.0.2.53', '[2001:db8::53]:5353'])
    expect(resolverState).toMatchObject({ options: { timeout: 5000, tries: 2 }, servers: ['192.0.2.53', '[2001:db8::53]:5353'] })
    resolverState.servers = null
    createOptOutDns([], 1000)
    expect(resolverState).toMatchObject({ options: { timeout: 1000, tries: 2 }, servers: null })
  })

  it('answers NXDOMAIN and NODATA empty and passes every other error with its code', async () => {
    const dns = createOptOutDns([])
    resolverState.answers = {
      'A nx.example': async () => Promise.reject(dnsError('ENOTFOUND')),
      'AAAA nx.example': async () => Promise.reject(dnsError('ENODATA')),
      'A broken.example': async () => Promise.reject(dnsError('ESERVFAIL')),
      'A ok.example': async () => ['192.0.2.1'],
      'CNAME alias.example': async () => ['target.example.net'],
      'CNAME nx.example': async () => Promise.reject(dnsError('ENOTFOUND')),
      'CNAME broken.example': async () => Promise.reject(dnsError('ETIMEOUT')),
    }
    expect(await dns.resolve4('nx.example')).toEqual([])
    expect(await dns.resolve6('nx.example')).toEqual([])
    expect(await dns.resolve4('ok.example')).toEqual(['192.0.2.1'])
    await expect(dns.resolve4('broken.example')).rejects.toMatchObject({ code: 'ESERVFAIL' })
    expect(await dns.resolveCname('alias.example')).toBe('target.example.net')
    expect(await dns.resolveCname('nx.example')).toBeNull()
    await expect(dns.resolveCname('broken.example')).rejects.toMatchObject({ code: 'ETIMEOUT' })
  })
})

function fakeDns(records: Record<string, string[] | string | Error>): OptOutDns {
  const answer = async (key: string) => {
    const value = records[key]
    if (value instanceof Error) throw value
    return value
  }
  return {
    resolve4: async (name) => ((await answer(`A ${name}`)) as string[] | undefined) ?? [],
    resolve6: async (name) => ((await answer(`AAAA ${name}`)) as string[] | undefined) ?? [],
    resolveCname: async (name) => ((await answer(`CNAME ${name}`)) as string | undefined) ?? null,
  }
}

describe('resolveDomain', () => {
  it('resolves both families, unmaps, drops special-purpose addresses, sorts and deduplicates', async () => {
    const lookup = await resolveDomain(
      fakeDns({
        'A example.org': ['198.51.100.7', '10.0.0.1', '192.0.2.10', '192.0.2.10', '127.0.0.1'],
        'AAAA example.org': ['2001:db8::10', '::ffff:192.0.2.99', 'fd00::1', '2001:DB8::2'],
      }),
      'example.org',
    )
    expect(lookup).toEqual({
      v4: { ok: true, addresses: ['192.0.2.10', '198.51.100.7'] },
      v6: { ok: true, addresses: ['2001:db8::2', '2001:db8::10'] },
      cname: null,
    })
  })

  it('treats NXDOMAIN as empty, a timeout as dnsTimeout and any other error as dnsFailed, per family', async () => {
    expect(await resolveDomain(fakeDns({}), 'nx.example')).toEqual({ v4: { ok: true, addresses: [] }, v6: { ok: true, addresses: [] }, cname: null })
    const lookup = await resolveDomain(fakeDns({ 'A x.example': dnsError('ETIMEOUT'), 'AAAA x.example': dnsError('ESERVFAIL') }), 'x.example')
    expect(lookup).toMatchObject({ v4: { ok: false, error: 'dnsTimeout' }, v6: { ok: false, error: 'dnsFailed' } })
  })

  it('records a CNAME chain only when it leaves the opted-out domain, at most 8 hops', async () => {
    const inside = await resolveDomain(fakeDns({ 'CNAME www.example.org': 'Origin.WWW.example.org.', 'A www.example.org': ['192.0.2.1'] }), 'www.example.org')
    expect(inside.cname).toBeNull()
    expect(inside.v4).toEqual({ ok: true, addresses: ['192.0.2.1'] })
    const cdn = await resolveDomain(
      fakeDns({ 'CNAME cdn-alias.example': 'Edge.CDN.example.net.', 'CNAME edge.cdn.example.net': 'pop1.cdn.example.net' }),
      'cdn-alias.example',
    )
    expect(cdn.cname).toEqual(['edge.cdn.example.net', 'pop1.cdn.example.net'])
    const loop = await resolveDomain(fakeDns({ 'CNAME a.example': 'b.example', 'CNAME b.example': 'a.example' }), 'a.example')
    expect(loop.cname).toHaveLength(8)
    // A failing CNAME query ends the chain; the address queries report the failure.
    const failing = await resolveDomain(fakeDns({ 'CNAME f.example': dnsError('ESERVFAIL'), 'A f.example': dnsError('ESERVFAIL') }), 'f.example')
    expect(failing).toMatchObject({ cname: null, v4: { ok: false, error: 'dnsFailed' } })
  })
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function announced(prefixes: string[]) {
  return { status: 'ok', data: { prefixes: prefixes.map((prefix) => ({ prefix, timelines: [] })) } }
}

async function failureOf(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(
    () => null,
    (error: unknown) => (error instanceof OptOutResolutionFailure ? error.code : `unexpected: ${String(error)}`),
  )
}

describe('createRipeStatSource', () => {
  it('asks for the announced prefixes of the AS number without following redirects', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return jsonResponse(announced(['203.0.113.0/24', '2001:db8:1::/48', '198.51.100.0/24']))
    }) as typeof fetch
    const source = createRipeStatSource('https://stat.ripe.example', fetchImpl)
    expect(await source.announcedPrefixes(64500, new AbortController().signal)).toEqual(['198.51.100.0/24', '203.0.113.0/24', '2001:db8:1::/48'])
    expect(calls[0]!.url).toBe('https://stat.ripe.example/data/announced-prefixes/data.json?resource=AS64500&sourceapp=scantor')
    expect(calls[0]!.init).toMatchObject({ redirect: 'manual', headers: { accept: 'application/json', 'user-agent': expect.stringMatching(/^scantor\//) } })
  })

  it('maps rate limits, other statuses, redirects, invalid answers and network errors to their codes', async () => {
    const source = (response: () => Promise<Response>) => createRipeStatSource('https://stat.ripe.example', (async () => response()) as typeof fetch)
    const signal = new AbortController().signal
    expect(await failureOf(source(async () => jsonResponse('slow down', 429)).announcedPrefixes(1, signal))).toBe('asnRateLimited')
    expect(await failureOf(source(async () => jsonResponse('oops', 500)).announcedPrefixes(1, signal))).toBe('asnHttpError')
    expect(
      await failureOf(source(async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example' } })).announcedPrefixes(1, signal)),
    ).toBe('asnHttpError')
    expect(await failureOf(source(async () => jsonResponse('{not json')).announcedPrefixes(1, signal))).toBe('asnInvalidResponse')
    expect(await failureOf(source(async () => jsonResponse({ status: 'error', data: {} })).announcedPrefixes(1, signal))).toBe('asnInvalidResponse')
    expect(await failureOf(source(async () => jsonResponse({ status: 'ok', data: { prefixes: [{ prefix: 7 }] } })).announcedPrefixes(1, signal))).toBe(
      'asnInvalidResponse',
    )
    expect(await failureOf(source(async () => Promise.reject(new TypeError('fetch failed'))).announcedPrefixes(1, signal))).toBe('asnUnreachable')
  })

  it('times out as asnTimeout and passes the caller’s abort on as it is', async () => {
    const hanging = (async (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      })) as typeof fetch
    const source = createRipeStatSource('https://stat.ripe.example', hanging, { timeoutMs: 20 })
    expect(await failureOf(source.announcedPrefixes(1, new AbortController().signal))).toBe('asnTimeout')
    const controller = new AbortController()
    const pending = source.announcedPrefixes(1, controller.signal)
    controller.abort(new Error('job stopped'))
    await expect(pending).rejects.toThrow('job stopped')
  })
})

describe('parseAnnouncedPrefixes', () => {
  it('masks, deduplicates and drops unparsable, special-purpose and too broad prefixes', () => {
    expect(
      parseAnnouncedPrefixes(
        announced(['198.51.100.77/24', '198.51.100.0/24', 'garbage', '10.0.0.0/8', '100.64.0.0/16', '11.0.0.0/7', '2001::/15', 'fd00::/48', '192.0.2.0/24']),
      ),
    ).toEqual(['192.0.2.0/24', '198.51.100.0/24'])
    expect(parseAnnouncedPrefixes(announced([]))).toEqual([])
  })

  it('refuses more than 50 000 prefixes with a code of its own (not the compile exclusion tooManyPrefixes)', () => {
    const prefixes = Array.from({ length: 50_001 }, (_, i) => `11.${Math.floor(i / 256) % 256}.${i % 256}.0/24`)
    expect(() => parseAnnouncedPrefixes(announced(prefixes))).toThrow(OptOutResolutionFailure)
    expect(() => parseAnnouncedPrefixes(announced(prefixes))).toThrow('opt-out resolution failed: asnTooManyPrefixes')
    expect(() => parseAnnouncedPrefixes(announced(prefixes.slice(0, 50_000)))).not.toThrow()
  })
})

describe('forEachLimit', () => {
  it('runs at most `limit` calls at once and stops taking items after an abort', async () => {
    let running = 0
    let peak = 0
    const seen: number[] = []
    await forEachLimit([1, 2, 3, 4, 5, 6], 2, new AbortController().signal, async (item) => {
      running++
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 5))
      seen.push(item)
      running--
    })
    expect(peak).toBe(2)
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6])

    const controller = new AbortController()
    const taken: number[] = []
    await forEachLimit([1, 2, 3, 4], 1, controller.signal, async (item) => {
      taken.push(item)
      if (item === 2) controller.abort()
    })
    expect(taken).toEqual([1, 2])
  })
})
