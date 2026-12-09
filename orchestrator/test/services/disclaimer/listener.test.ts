import { type IncomingHttpHeaders, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDisclaimerServer, type DisclaimerListenerOptions, FORM_BODY_LIMIT_BYTES, sanitizeUserAgent } from '../../../server/services/disclaimer/listener'
import { DISCLAIMER_CSP, disclaimerHeaders, hostnameOfHostHeader, isDisclaimerHostHeader } from '../../../server/services/disclaimer/headers'
import { clearDisclaimerPageCache } from '../../../server/services/disclaimer/render'
import { type DisclaimerState, disclaimerStateOf } from '../../../server/services/disclaimer/settings'
import type { DisclaimerDoc } from '../../../server/types/documents'
import { FailureLimiter } from '../../../server/utils/failure-limiter'
import { closeServer } from '../../../server/utils/http-listener'
import { configureLogger, useLogger } from '../../../server/utils/logger'
import { TrustedProxies } from '../../../server/utils/trusted-proxy'
import type { OptOutSubmissionOutcome } from '../../../shared/utils/enums'

// The disclaimer listener (docs/api.md §9, security.md DSC-1..DSC-9), as an in-process server with injected state,
// limiters, sandbox peers and a stubbed submitOptOutRequest: the host-name check, the paths, the headers, the GET and
// POST limiters before any other work, the request-origin checks, the body caps and every outcome of a submission.

const HOST = 'disclaimer.example.com'
const URL_ = `https://${HOST}`
const FORM_START = '<form class="scantor-opt-out" id="opt-out"'
const REQUEST_ID = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b'
const VALID = 'targets=192.0.2.10%0Aexample.org&name=Jane&email=noc%40example.org&message=Please&website='

type SubmitResult = Awaited<ReturnType<DisclaimerListenerOptions['submit']>>

let server: Server | null = null
let port = 0
let state: DisclaimerState
let loadState: () => Promise<DisclaimerState>
let trusted = false
let submitResult: () => Promise<SubmitResult>
const submitted: Parameters<DisclaimerListenerOptions['submit']>[] = []
const outcomes: OptOutSubmissionOutcome[] = []
const sandbox = new Set<string>()
let lines: Record<string, unknown>[] = []

function doc(content = '# Research scans\n\nYour address: {{visitorIp}}\n\n{{optOutForm}}', overrides: Partial<DisclaimerDoc> = {}): DisclaimerDoc {
  const at = new Date('2026-10-21T09:00:00Z')
  return {
    _id: 'disclaimer',
    enabled: true,
    format: 'markdown',
    title: 'Scans',
    content,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    updatedBy: 'admin',
    ...overrides,
  }
}

async function start(overrides: Partial<DisclaimerListenerOptions> = {}): Promise<void> {
  server = createDisclaimerServer({
    disclaimerUrl: URL_,
    isTrustedProxy: () => trusted,
    limiter: new FailureLimiter(10, 60_000, 100_000),
    getLimiter: new FailureLimiter(600, 60_000, 100_000),
    isSandboxPeer: (peer: string | undefined) => !!peer && sandbox.has(peer.replace(/^::ffff:/, '')),
    submissionLimit: 5,
    retentionDays: 90,
    loadState: () => loadState(),
    submit: async (...args) => {
      submitted.push(args)
      return submitResult()
    },
    recordOutcome: (outcome) => outcomes.push(outcome),
    log: useLogger('disclaimer'),
    ...overrides,
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
}

beforeEach(async () => {
  state = disclaimerStateOf(doc(), URL_)
  loadState = async () => state
  trusted = false
  submitResult = async () => ({ kind: 'accepted', optOutRequestId: REQUEST_ID })
  submitted.length = 0
  outcomes.length = 0
  sandbox.clear()
  lines = []
  configureLogger({ level: 'debug', format: 'json', write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) })
  clearDisclaimerPageCache()
  await start()
})

afterEach(async () => {
  if (server) await closeServer(server)
  server = null
  configureLogger({ level: 'error', write: () => {} })
})

interface Answer {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

interface Send {
  method?: string
  path?: string
  /** the Host header; null sends none */
  host?: string | null
  headers?: Record<string, string | number>
  body?: string | Buffer
  /** writes the body in pieces without Content-Length (chunked) */
  chunks?: Buffer[]
}

function send(options: Send = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { ...options.headers }
    if (options.host !== null) headers.host = options.host ?? HOST
    if (options.body !== undefined && headers['content-length'] === undefined) headers['content-length'] = Buffer.byteLength(options.body)
    const req = request({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path ?? '/', headers, setHost: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (options.chunks) for (const chunk of options.chunks) req.write(chunk)
    req.end(options.body)
  })
}

function post(body: string, headers: Record<string, string | number> = {}): Promise<Answer> {
  return send({ method: 'POST', path: '/opt-out', body, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } })
}

function expectHtmlHeaders(answer: Answer, https = true): void {
  expect(answer.headers['content-security-policy']).toBe(DISCLAIMER_CSP)
  expect(answer.headers['x-content-type-options']).toBe('nosniff')
  expect(answer.headers['referrer-policy']).toBe('same-origin')
  expect(answer.headers['cache-control']).toBe('no-store')
  expect(answer.headers['strict-transport-security']).toBe(https ? 'max-age=31536000' : undefined)
  expect(answer.headers['set-cookie']).toBeUndefined()
}

describe('host and target', () => {
  it.each(['evil.example', 'scantor.example.com', `x.${HOST}`, '203.0.113.1'])('answers 421 in plain text for Host %s', async (host) => {
    const answer = await send({ host, path: '/' })
    expect(answer.status).toBe(421)
    expect(answer.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(answer.body).toBe('Misdirected Request: this listener serves only the disclaimer page.\n')
    expect(answer.headers['cache-control']).toBe('no-store')
  })

  it('refuses a request without a Host header (Node answers 400 itself)', async () => {
    expect((await send({ host: null })).status).toBe(400)
  })

  it.each([HOST, `${HOST}:443`, `${HOST}:8443`, `${HOST}:3002`, 'DISCLAIMER.Example.COM', `${HOST}.`, `${HOST}.:443`])(
    'serves the page for Host %s (host names, ports ignored)',
    async (host) => {
      const answer = await send({ host })
      expect(answer.status).toBe(200)
      expect(answer.body).toContain(FORM_START)
    },
  )

  it('serves its host name for a disclaimer URL written as an absolute name (trailing dot)', async () => {
    await closeServer(server!)
    await start({ disclaimerUrl: `${URL_}.` })
    for (const host of [HOST, `${HOST}.`]) expect((await send({ host })).status, host).toBe(200)
    expect((await send({ host: `x.${HOST}` })).status).toBe(421)
  })

  it('answers 400 for an absolute-form or other non-origin-form target', async () => {
    for (const path of [`http://${HOST}/`, '*']) {
      const answer = await send({ path, method: path === '*' ? 'OPTIONS' : 'GET' })
      expect(answer.status, path).toBe(400)
      expect(answer.body).toContain('<h1>Bad request</h1>')
      expectHtmlHeaders(answer)
    }
  })
})

describe('paths', () => {
  it.each(['/api/health', '/_nuxt/x', '/mcp', '/favicon.ico', '/index.html', '/opt-out/', '/.well-known/security.txt'])('answers 404 for %s', async (path) => {
    for (const method of ['GET', 'POST']) {
      const answer = await send({ method, path })
      expect(answer.status, `${method} ${path}`).toBe(404)
      expect(answer.body).toContain('<h1>Not found</h1><p>There is nothing here.</p>')
      expectHtmlHeaders(answer)
    }
    expect(submitted).toEqual([])
  })

  it('serves the published page with the visitor address and the form on GET /, also with a query', async () => {
    for (const path of ['/', '/?utm=x']) {
      const answer = await send({ path })
      expect(answer.status).toBe(200)
      expect(answer.headers['content-type']).toBe('text/html; charset=utf-8')
      expectHtmlHeaders(answer)
      expect(answer.body).toContain('<p>Your address: 127.0.0.1</p>')
      expect(answer.body).toContain(FORM_START)
    }
  })

  it('answers HEAD with the headers and length of GET and no body', async () => {
    const get = await send()
    const head = await send({ method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    expect(head.headers['content-length']).toBe(get.headers['content-length'])
    expect(Number(head.headers['content-length'])).toBe(Buffer.byteLength(get.body))
    expectHtmlHeaders(head)
  })

  it('answers 404 while the page is not published', async () => {
    state = disclaimerStateOf(doc('# Hi', { enabled: false }), URL_)
    const answer = await send()
    expect(answer.status).toBe(404)
    expect(answer.body).toContain('<h1>Not found</h1>')
  })

  it('answers 405 with Allow for other methods', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      const answer = await send({ method, path: '/', body: method === 'POST' ? 'x=1' : undefined })
      expect(answer.status, method).toBe(405)
      expect(answer.headers.allow).toBe('GET, HEAD')
      expect(answer.body).toContain('<h1>Method not allowed</h1>')
    }
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const answer = await send({ method, path: '/opt-out' })
      expect(answer.status, method).toBe(405)
      expect(answer.headers.allow).toBe('GET, HEAD, POST')
    }
  })

  it('redirects GET and HEAD /opt-out to the form', async () => {
    for (const method of ['GET', 'HEAD']) {
      const answer = await send({ method, path: '/opt-out' })
      expect(answer.status).toBe(303)
      expect(answer.headers.location).toBe('/#opt-out')
      expect(answer.body).toBe('')
      expect(answer.headers['cache-control']).toBe('no-store')
    }
  })

  it('sends HSTS only for an https disclaimer URL', async () => {
    await closeServer(server!)
    await start({ disclaimerUrl: 'http://disclaimer.localhost:3002' })
    const answer = await send({ host: 'disclaimer.localhost:3002' })
    expect(answer.status).toBe(200)
    expectHtmlHeaders(answer, false)
  })

  it('answers 503 with Retry-After when the state cannot be read, and logs only the path', async () => {
    loadState = async () => {
      throw new Error('mongo down')
    }
    const answer = await send({ path: '/?secret=1' })
    expect(answer.status).toBe(503)
    expect(answer.headers['retry-after']).toBe('60')
    expect(answer.body).toContain('<h1>Temporarily unavailable</h1>')
    const error = lines.find((line) => line.level === 'error')
    expect(error).toMatchObject({ msg: 'disclaimer listener request failed', path: '/' })
  })
})

describe('GET limiter', () => {
  it('answers 429 with the static page once a client network used its GETs and HEADs, every path counted', async () => {
    await closeServer(server!)
    await start({ getLimiter: new FailureLimiter(3, 60_000, 100_000) })
    expect((await send()).status).toBe(200)
    expect((await send({ method: 'HEAD' })).status).toBe(200)
    expect((await send({ path: '/nothing' })).status).toBe(404)
    const answer = await send()
    expect(answer.status).toBe(429)
    expect(answer.headers['retry-after']).toBe('60')
    expect(answer.body).toContain('<h1>Too many requests</h1>')
    expectHtmlHeaders(answer)
    // Another client network (behind a trusted proxy) is not affected.
    trusted = true
    expect((await send({ headers: { 'x-forwarded-for': '203.0.113.7' } })).status).toBe(200)
  })
})

describe('POST /opt-out', () => {
  it('accepts a valid submission and shows the reference of the stored request', async () => {
    trusted = true
    const answer = await post(VALID, { 'x-forwarded-for': '198.51.100.1, 203.0.113.77', 'user-agent': 'Mozilla/5.0\t(X11)' })
    expect(answer.status).toBe(200)
    expectHtmlHeaders(answer)
    expect(answer.body).toContain(`Reference: <code>${REQUEST_ID}</code>`)
    expect(answer.body).not.toContain(FORM_START)
    expect(answer.body).toContain('<p>Your address: 203.0.113.77</p>')
    expect(submitted).toEqual([
      [
        {
          targets: [
            { kind: 'ip', value: '192.0.2.10' },
            { kind: 'domain', value: 'example.org' },
          ],
          name: 'Jane',
          email: 'noc@example.org',
          message: 'Please',
          clientIp: '203.0.113.77',
          clientNet: '203.0.113.77/32',
          clientBlock: '203.0.113.0/24',
          userAgent: 'Mozilla/5.0(X11)',
        },
        { perNetPerHour: 5 },
      ],
    ])
    expect(outcomes).toEqual(['accepted'])
    const access = lines.filter((line) => line.msg === 'opt-out submission')
    expect(access).toEqual([
      expect.objectContaining({ level: 'info', clientNet: '203.0.113.77/32', outcome: 'accepted', status: 200, optOutRequestId: REQUEST_ID }),
    ])
    expect(access[0]!.requestId).toMatch(/^[0-9a-f-]{36}$/)
    // No form field reaches the log.
    const logged = JSON.stringify(lines)
    for (const field of ['192.0.2.10', 'example.org', 'Jane', 'Please', 'Mozilla']) expect(logged).not.toContain(field)
  })

  it('accepts the content type with parameters', async () => {
    expect((await post(VALID, { 'content-type': 'Application/X-WWW-Form-Urlencoded; charset=UTF-8' })).status).toBe(200)
  })

  it('answers 400 with the submitted values and the errors, escaped', async () => {
    const answer = await post('targets=10.0.0.1%0A%3Cb%3E&name=%3Cscript%3E&email=nope&message=')
    expect(answer.status).toBe(400)
    expect(answer.body).toContain('<p>Your request was not submitted:</p>')
    expect(answer.body).toContain('<li>Line 1 (10.0.0.1): private, local and other special-purpose addresses cannot be opted out.</li>')
    expect(answer.body).toContain('<li>Line 2 (&lt;b&gt;): must be an IP address, a CIDR range, a domain or an AS number (AS64500).</li>')
    expect(answer.body).toContain('<li>Enter a valid email address or leave the field empty.</li>')
    expect(answer.body).toContain('>10.0.0.1\n&lt;b&gt;</textarea>')
    expect(answer.body).toContain('value="&lt;script&gt;"')
    expect(answer.body).toContain('value="nope"')
    expect(answer.body).not.toContain('<script>')
    expect(submitted).toEqual([])
    expect(outcomes).toEqual(['invalid'])
  })

  it('answers a filled honeypot like a success with a reference that is stored nowhere', async () => {
    const answer = await post(`${VALID.replace('&website=', '&website=https%3A%2F%2Fspam.example')}`)
    expect(answer.status).toBe(200)
    const reference = /Reference: <code>([0-9a-f-]{36})<\/code>/.exec(answer.body)?.[1]
    expect(reference).toBeDefined()
    expect(reference).not.toBe(REQUEST_ID)
    expect(submitted).toEqual([])
    expect(outcomes).toEqual(['honeypot'])
  })

  it.each([
    [{ kind: 'rateLimited' } as const, 429, '3600', 'Too many requests from your address. Please try again later.', 'rateLimited'],
    [{ kind: 'pendingCap' } as const, 503, '3600', 'Opt-out requests cannot be accepted right now. Please try again later.', 'unavailable'],
  ])('maps the outcome %o to %i with Retry-After %s', async (result, status, retryAfter, message, outcome) => {
    submitResult = async () => result
    const answer = await post(VALID)
    expect(answer.status).toBe(status)
    expect(answer.headers['retry-after']).toBe(retryAfter)
    expect(answer.body).toContain(`<li>${message}</li>`)
    // The values stay in the form for a later attempt.
    expect(answer.body).toContain('>192.0.2.10\nexample.org</textarea>')
    expect(outcomes).toEqual([outcome])
  })

  it('answers 503 with Retry-After 60 when storing fails', async () => {
    submitResult = async () => {
      throw new Error('mongo down')
    }
    const answer = await post(VALID)
    expect(answer.status).toBe(503)
    expect(answer.headers['retry-after']).toBe('60')
    expect(answer.body).toContain('<li>Opt-out requests cannot be accepted right now. Please try again later.</li>')
    expect(outcomes).toEqual(['unavailable'])
  })

  it('answers 404 while the form is not active, without reading the body', async () => {
    state = disclaimerStateOf(doc('# No form here'), URL_)
    let answer = await post(VALID)
    expect(answer.status).toBe(404)
    expect(answer.body).toContain('<h1>Not found</h1>')
    state = disclaimerStateOf(doc(undefined, { enabled: false }), URL_)
    answer = await post(VALID)
    expect(answer.status).toBe(404)
    expect(outcomes).toEqual(['inactive', 'inactive'])
    expect(submitted).toEqual([])
  })

  it('answers 415 for another content type, with the form', async () => {
    for (const contentType of ['application/json', 'multipart/form-data; boundary=x', 'text/plain']) {
      const answer = await post('{"targets":"192.0.2.1"}', { 'content-type': contentType })
      expect(answer.status, contentType).toBe(415)
      expect(answer.body).toContain('<li>The form must be sent as a web form.</li>')
      expect(answer.body).toContain(FORM_START)
    }
    expect(outcomes).toEqual(['invalid', 'invalid', 'invalid'])
  })

  it('answers 413 by Content-Length and while streaming, at 64 KiB', async () => {
    expect(FORM_BODY_LIMIT_BYTES).toBe(65_536)
    const big = `targets=${'a'.repeat(FORM_BODY_LIMIT_BYTES)}`
    const declared = await post(big)
    expect(declared.status).toBe(413)
    expect(declared.body).toContain('<li>The request is too large.</li>')
    const streamed = await send({
      method: 'POST',
      path: '/opt-out',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      chunks: Array.from({ length: 5 }, () => Buffer.alloc(16_384, 'a')),
    })
    expect(streamed.status).toBe(413)
    // Exactly the limit passes the cap (and fails the form).
    const exact = await post(`targets=${'a'.repeat(FORM_BODY_LIMIT_BYTES - 'targets='.length)}`)
    expect(exact.status).toBe(400)
    expect(exact.body).toContain('<li>The list of targets is too long.</li>')
    expect(outcomes).toEqual(['invalid', 'invalid', 'invalid'])
  })

  it('refuses a peer in the sandbox subnets of the trusted proxy resolver with 403, IPv4-mapped peers included', async () => {
    await closeServer(server!)
    const proxies = new TrustedProxies(
      [],
      { resolve: async () => [], untrustedSubnets: async () => ['127.0.0.0/8'], tunnelSubnets: async () => [], attachedSubnets: () => [] },
      useLogger('disclaimer'),
    )
    await proxies.refresh()
    await start({ isSandboxPeer: (peer) => proxies.isUntrustedPeer(peer) })
    const answer = await post(VALID)
    expect(answer.status).toBe(403)
    expect(answer.body).toContain('<li>The request was refused.</li>')
    expect(proxies.isUntrustedPeer('::ffff:127.0.0.1')).toBe(true)
    expect(submitted).toEqual([])
    expect(outcomes).toEqual(['refused'])
  })

  it.each([
    [{ origin: 'https://evil.example' }, 403],
    [{ origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' }, 403],
    [{ origin: 'null', 'sec-fetch-site': 'cross-site' }, 403],
    [{ origin: 'null' }, 403],
    [{ origin: 'null', 'sec-fetch-site': 'same-site' }, 403],
    [{ 'sec-fetch-site': 'cross-site' }, 403],
    [{ 'sec-fetch-site': 'same-site' }, 403],
    [{ origin: 'not a url' }, 403],
    [{ origin: `https://x.${HOST}` }, 403],
    [{ origin: 'null', 'sec-fetch-site': 'same-origin' }, 200],
    [{ origin: URL_, 'sec-fetch-site': 'same-origin' }, 200],
    [{ origin: `http://${HOST}:8443` }, 200],
    [{ origin: 'https://DISCLAIMER.example.com' }, 200],
    [{ 'sec-fetch-site': 'none' }, 200],
    [{}, 200],
  ])('checks the request origin %o → %i', async (headers, status) => {
    const answer = await post(VALID, headers)
    expect(answer.status).toBe(status)
    if (status === 403) {
      expect(answer.body).toContain('<li>The request was refused.</li>')
      expect(outcomes).toEqual(['refused'])
      expect(submitted).toEqual([])
    }
  })

  it('runs the burst limiter before any other check, and counts refused POSTs too', async () => {
    await closeServer(server!)
    await start({ limiter: new FailureLimiter(3, 60_000, 100_000) })
    expect((await post('{}', { 'content-type': 'application/json' })).status).toBe(415)
    expect((await post(VALID, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await post('targets=')).status).toBe(400)
    // Blocked now: neither the content type nor the size nor the origin is looked at any more.
    for (const answer of [
      await post(VALID),
      await post('{}', { 'content-type': 'application/json' }),
      await post(`targets=${'a'.repeat(FORM_BODY_LIMIT_BYTES)}`),
      await post(VALID, { origin: 'https://evil.example' }),
    ]) {
      expect(answer.status).toBe(429)
      expect(answer.headers['retry-after']).toBe('60')
      expect(answer.body).toContain('<li>Too many requests from your address. Please try again later.</li>')
    }
    expect(submitted).toEqual([])
    expect(outcomes).toEqual(['invalid', 'refused', 'invalid', 'rateLimited', 'rateLimited', 'rateLimited', 'rateLimited'])
    // The limit is per client network: another IPv6 /64 behind a trusted proxy may still post; the same /64 may not.
    trusted = true
    expect((await post(VALID, { 'x-forwarded-for': '2001:db8:1:2::1' })).status).toBe(200)
    expect((await post(VALID, { 'x-forwarded-for': '2001:db8:1:2::ffff' })).status).toBe(200)
    expect((await post(VALID, { 'x-forwarded-for': '2001:db8:1:2:abcd::1' })).status).toBe(200)
    expect((await post(VALID, { 'x-forwarded-for': '2001:db8:1:2::2' })).status).toBe(429)
    expect(submitted.map(([input]) => [input.clientNet, input.clientBlock])).toEqual(Array(3).fill(['2001:db8:1:2::/64', '2001:db8:1::/48']))
  })
})

describe('headers', () => {
  it('compares host names: lowercase, without port, IPv6 brackets and a trailing dot', () => {
    expect(hostnameOfHostHeader('Disclaimer.Example.COM:8443')).toBe(HOST)
    expect(hostnameOfHostHeader(`${HOST}.`)).toBe(HOST)
    expect(hostnameOfHostHeader('[2001:DB8::1]:443')).toBe('2001:db8::1')
    for (const host of [undefined, '', ':443', '[]', '[::1', ' ']) expect(hostnameOfHostHeader(host), String(host)).toBeNull()
    expect(isDisclaimerHostHeader(`${HOST}:3000`, URL_)).toBe(true)
    expect(isDisclaimerHostHeader(HOST, 'http://disclaimer.example.com:3002')).toBe(true)
    expect(isDisclaimerHostHeader(`x.${HOST}`, URL_)).toBe(false)
    expect(isDisclaimerHostHeader(HOST, null)).toBe(false)
    expect(isDisclaimerHostHeader('[::1]:3002', 'http://[::1]:3002')).toBe(true)
    // An absolute name on either side is the same host name (utils/hostname.ts, as the startup checks compare it).
    expect(isDisclaimerHostHeader(HOST, `${URL_}.`)).toBe(true)
    expect(isDisclaimerHostHeader(`${HOST}.:443`, `${URL_}.`)).toBe(true)
  })

  it('sets the page policy on every HTML answer, HSTS only for https and no-store on request', () => {
    expect(disclaimerHeaders({ https: true, noStore: true })).toEqual({
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'content-type': 'text/html; charset=utf-8',
      'strict-transport-security': 'max-age=31536000',
      'cache-control': 'no-store',
    })
    expect(disclaimerHeaders({ https: false, noStore: false })).not.toHaveProperty('strict-transport-security')
    expect(disclaimerHeaders({ https: false, noStore: false })).not.toHaveProperty('cache-control')
  })
})

describe('sanitizeUserAgent', () => {
  it('removes control characters, cuts at 512 characters and maps empty to null', () => {
    expect(sanitizeUserAgent('curl/8.0\r\n\u0000x')).toBe('curl/8.0x')
    expect(sanitizeUserAgent('a'.repeat(600))).toBe('a'.repeat(512))
    expect(sanitizeUserAgent('\u0001\u0002')).toBeNull()
    expect(sanitizeUserAgent('')).toBeNull()
    expect(sanitizeUserAgent(undefined)).toBeNull()
  })
})
