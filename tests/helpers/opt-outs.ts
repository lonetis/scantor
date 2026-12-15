import { randomInt } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { join } from 'node:path'
import type { JobRef, Page } from '#shared/types/common'
import type { Disclaimer, DisclaimerPreview } from '#shared/types/disclaimer'
import type { OptOut, OptOutBlocklist, OptOutCheck, OptOutExportFile, OptOutImportResult, OptOutRequest } from '#shared/types/opt-outs'
import { ApiError, ok, type ApiClient, type ApiResponse, type QueryParams } from './api-client'
import { rawRequest, stackValue, type RawRequestOptions, type RawResponse } from './api-auth'
import { apiErrorOf, waitFor } from './api-scans'
import { CONTAINERS, docker, innerDocker, type ExecResult } from './docker'
import { env } from './env'
import { withFileLock } from './file-lock'
import { containerImage } from './security'
import { holdDomainList } from './singletons'
import { unique } from './unique'

// The disclaimer page and the opt-out list of the test stack (docs/api.md tags disclaimer and opt-outs, docs/nodes.md
// §9, docs/testing.md §9): the admin routes by operationId, the public opt-out form as a browser posts it (through
// Traefik, the stand-in tunnel or the listener's published port), the opt-out requests and opt-outs a test created
// (deleted afterwards), documentation targets that differ per test, waits for compiles and enforcement, the kernel
// table of a node, and white-box changes of the blocklist meta document.
//
// The disclaimer page and the blocklist are master-wide singletons. Global setup publishes one page with the form; specs
// that edit it hold withDisclaimer (helpers/singletons.ts). Opt-outs that cover addresses advance requiredRevision and
// gate placement in strict mode, so only the serial `optouts` project creates them, each test inside
// withAddressCoverage; the other projects create domains below `.example` (NXDOMAIN, no addresses) or DNS-only domains.

// ── the stack's disclaimer page ──────────────────────────────────────────────────────────────────────────────

/** SCANTOR_DISCLAIMER_URL of the test stack (https://disclaimer.scantor.localhost, through Traefik). */
export function disclaimerUrl(): string {
  return stackValue('SCANTOR_DISCLAIMER_URL').replace(/\/+$/, '')
}

/** The host name of the disclaimer URL (the listener compares host names only). */
export function disclaimerHost(): string {
  return new URL(disclaimerUrl()).hostname
}

/** The disclaimer listener as published on the runner (docker-compose.ports.yml), bypassing Traefik. */
export function disclaimerListenerUrl(): string {
  return `http://${stackValue('SCANTOR_BIND_ADDRESS')}:${stackValue('SCANTOR_DISCLAIMER_PORT')}`
}

/** The disclaimer page through the stand-in Cloudflare Tunnel: its second route, on the tunnel URL's port. */
export function disclaimerTunnelUrl(): string {
  return `https://${disclaimerHost()}:${new URL(env.tunnelUrl).port}`
}

/** The Content-Security-Policy of every HTML answer of the disclaimer listener (no script, only its own form). */
export const DISCLAIMER_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"

/** The listener's answer to a Host that is not the disclaimer host. */
export const LISTENER_MISDIRECTED = 'Misdirected Request: this listener serves only the disclaimer page.\n'

/** The dashboard listener's answer to the disclaimer host (R21). */
export const DASHBOARD_MISDIRECTED = 'Misdirected Request: the disclaimer page is served by its own listener.\n'

/** One request to the disclaimer page (`base` defaults to the disclaimer URL through Traefik). */
export function disclaimerRequest(path: string, options: RawRequestOptions & { base?: string } = {}): Promise<RawResponse> {
  const { base, ...rest } = options
  return rawRequest(`${base ?? disclaimerUrl()}${path}`, rest)
}

// ── admin routes ─────────────────────────────────────────────────────────────────────────────────────────────

export const getDisclaimer = (api: ApiClient) => api.call<Disclaimer>('getDisclaimer')
export const updateDisclaimer = (api: ApiClient, body: unknown) => api.call<Disclaimer>('updateDisclaimer', { body })
export const previewDisclaimer = (api: ApiClient, body: unknown) => api.call<DisclaimerPreview>('previewDisclaimer', { body })

export const listOptOuts = (api: ApiClient, query: QueryParams = {}) => api.call<Page<OptOut>>('listOptOuts', { query })
export const getOptOut = (api: ApiClient, optOutId: string) => api.call<OptOut>('getOptOut', { path: { optOutId } })
export const createOptOut = (api: ApiClient, body: unknown) => api.call<OptOut>('createOptOut', { body })
export const updateOptOut = (api: ApiClient, optOutId: string, body: unknown) => api.call<OptOut>('updateOptOut', { path: { optOutId }, body })
export const deleteOptOut = (api: ApiClient, optOutId: string) => api.call('deleteOptOut', { path: { optOutId } })
export const checkOptOut = (api: ApiClient, target: string) => api.call<OptOutCheck>('checkOptOut', { body: { target } })
export const getOptOutBlocklist = (api: ApiClient, query: { prefixes?: boolean } = {}) => api.call<OptOutBlocklist>('getOptOutBlocklist', { query })
export const refreshOptOuts = (api: ApiClient, body: { full?: boolean } = {}) => api.call<{ job: JobRef }>('refreshOptOuts', { body })
/** exportOptOuts: the JSON export file (`body`), or with `format: 'text'` one value per line (`raw`). */
export const exportOptOuts = (api: ApiClient, query: QueryParams = {}) => api.call<OptOutExportFile>('exportOptOuts', { query })
export const importOptOuts = (api: ApiClient, body: unknown) => api.call<OptOutImportResult>('importOptOuts', { body })

export const listOptOutRequests = (api: ApiClient, query: QueryParams = {}) => api.call<Page<OptOutRequest>>('listOptOutRequests', { query })
export const getOptOutRequest = (api: ApiClient, optOutRequestId: string) => api.call<OptOutRequest>('getOptOutRequest', { path: { optOutRequestId } })
export const approveOptOutRequest = (api: ApiClient, optOutRequestId: string, body: unknown = {}) =>
  api.call<OptOutRequest>('approveOptOutRequest', { path: { optOutRequestId }, body })
export const rejectOptOutRequest = (api: ApiClient, optOutRequestId: string, body: unknown = {}) =>
  api.call<OptOutRequest>('rejectOptOutRequest', { path: { optOutRequestId }, body })
export const deleteOptOutRequest = (api: ApiClient, optOutRequestId: string) => api.call('deleteOptOutRequest', { path: { optOutRequestId } })
export const deleteOptOutRequests = (api: ApiClient, query: { state: string; clientBlock: string }) =>
  api.call<{ deleted: number }>('deleteOptOutRequests', { query })

/** The error of a non-2xx answer; throws with the response when the status or the code differ. */
export const errorOf = apiErrorOf

/** The `path: message` lines of a 400 validationFailed answer (throws for any other answer). */
export function issuesOf(response: ApiResponse): string[] {
  const error = apiErrorOf(response, 400, 'validationFailed')
  return ((error.details?.issues ?? []) as { path: string; message: string }[]).map((issue) => `${issue.path}: ${issue.message}`)
}

/** Creates an opt-out that must be created (201) and registers it with `cleanup`. */
export async function mustCreateOptOut(api: ApiClient, cleanup: OptOutCleanup, body: Record<string, unknown>): Promise<OptOut> {
  const response = await createOptOut(api, body)
  if (response.status === 201) cleanup.optOut(response.body.id)
  if (response.status !== 201) throw new ApiError(`createOptOut ${JSON.stringify(body)}`, response)
  return response.body
}

/** Imports opt-outs that must be imported (200) and registers every opt-out of the answer with `cleanup`. */
export async function mustImportOptOuts(api: ApiClient, cleanup: OptOutCleanup, body: Record<string, unknown>): Promise<OptOutImportResult> {
  const response = await importOptOuts(api, body)
  if (response.status !== 200) throw new ApiError(`importOptOuts ${JSON.stringify(body).slice(0, 500)}`, response)
  cleanup.imported(response.body)
  return response.body
}

// ── the opt-out form ─────────────────────────────────────────────────────────────────────────────────────────

/** The fields of the opt-out form (docs/api.md §9); `website` is the honeypot. */
export interface OptOutFormFields {
  targets: string
  name?: string
  email?: string
  message?: string
  website?: string
}

export interface OptOutFormAnswer {
  status: number
  headers: IncomingHttpHeaders
  html: string
  /** the reference of the success block, or null */
  reference: string | null
  /** the messages of the form's error block (HTML entities decoded) */
  errors: string[]
}

/** The User-Agent the helpers send, which a request stores (`userAgent`). */
export const FORM_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) scantor-tests'

/** The headers a browser sends with a same-origin form POST of the disclaimer page. */
export function browserFormHeaders(origin = disclaimerUrl()): Record<string, string> {
  return { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', 'User-Agent': FORM_USER_AGENT }
}

/** The urlencoded body of the form, as a browser encodes it (every field, the honeypot empty unless given). */
export function encodeOptOutForm(fields: OptOutFormFields): string {
  return new URLSearchParams({
    targets: fields.targets,
    name: fields.name ?? '',
    email: fields.email ?? '',
    message: fields.message ?? '',
    website: fields.website ?? '',
  }).toString()
}

function decodeEntities(text: string): string {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&')
}

/** The reference of the form's success block. */
export function formReference(html: string): string | null {
  return /Reference: <code>([^<]+)<\/code>/.exec(html)?.[1] ?? null
}

/** The messages of the form's error block, decoded. */
export function formErrors(html: string): string[] {
  const block = /<div class="scantor-opt-out-errors"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1]
  if (!block) return []
  return [...block.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((match) => decodeEntities(match[1]!))
}

/**
 * POSTs the opt-out form (`/opt-out` of `base`, the disclaimer URL through Traefik by default) with the headers of a
 * browser's same-origin submission unless `headers` replaces them; `body` replaces the encoded fields.
 */
export async function postOptOutForm(
  fields: OptOutFormFields,
  options: { base?: string; headers?: Record<string, string>; body?: Buffer | string; chunked?: boolean } = {},
): Promise<OptOutFormAnswer> {
  const response = await disclaimerRequest('/opt-out', {
    base: options.base,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(options.headers ?? browserFormHeaders()) },
    body: options.body ?? encodeOptOutForm(fields),
    chunked: options.chunked,
  })
  const html = response.text()
  return { status: response.status, headers: response.headers, html, reference: formReference(html), errors: formErrors(html) }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * Submits an opt-out request through the form (Traefik) and returns its id, registered with `cleanup`; fails unless the
 * form accepted it (200 with a reference).
 */
export async function submitOptOutRequest(
  cleanup: OptOutCleanup,
  targets: string[],
  fields: Omit<OptOutFormFields, 'targets'> = {},
  options: { base?: string } = {},
): Promise<string> {
  const answer = await postOptOutForm({ ...fields, targets: targets.join('\n') }, options)
  if (answer.status !== 200 || !answer.reference || !UUID.test(answer.reference)) {
    throw new Error(`the opt-out form answered ${answer.status} without a reference: ${JSON.stringify(answer.errors)} ${answer.html.slice(0, 500)}`)
  }
  cleanup.request(answer.reference)
  return answer.reference
}

// ── cleanup ──────────────────────────────────────────────────────────────────────────────────────────────────

/** The opt-outs and opt-out requests of one test, deleted by `run()` (a 404 counts as deleted). */
export class OptOutCleanup {
  private readonly optOuts = new Set<string>()
  private readonly requests = new Set<string>()

  constructor(private readonly adminApi: ApiClient) {}

  optOut(optOutId: string): void {
    this.optOuts.add(optOutId)
  }

  request(optOutRequestId: string): void {
    this.requests.add(optOutRequestId)
  }

  /** Registers the opt-outs an approval created or matched. */
  approved(request: Pick<OptOutRequest, 'optOutIds'>): void {
    for (const id of request.optOutIds) this.optOuts.add(id)
  }

  /** Registers the opt-outs an import created or matched (every item of its answer). */
  imported(result: Pick<OptOutImportResult, 'items'>): void {
    for (const item of result.items) this.optOuts.add(item.id)
  }

  /** Deletes everything registered: the opt-outs first, then the requests. Throws the first error after trying all. */
  async run(): Promise<void> {
    const errors: unknown[] = []
    const remove = async (what: string, call: () => Promise<ApiResponse>) => {
      try {
        const response = await call()
        if (response.status !== 204 && response.status !== 404) throw new ApiError(what, response)
      } catch (error) {
        errors.push(error)
      }
    }
    for (const id of this.optOuts) await remove(`deleteOptOut ${id}`, () => deleteOptOut(this.adminApi, id))
    for (const id of this.requests) await remove(`deleteOptOutRequest ${id}`, () => deleteOptOutRequest(this.adminApi, id))
    this.optOuts.clear()
    this.requests.clear()
    if (errors.length > 0) throw errors[0]
  }
}

/**
 * The body of an `optOuts` fixture: `base.extend({ optOuts: optOutCleanupFixture })`. A test with it may change the
 * domain list, so it holds the list shared (withDomainListChange) until its cleanup was compiled.
 */
export async function optOutCleanupFixture({ adminApi }: { adminApi: ApiClient }, use: (cleanup: OptOutCleanup) => Promise<void>): Promise<void> {
  const cleanup = new OptOutCleanup(adminApi)
  await withDomainListChange(async () => {
    try {
      await use(cleanup)
    } finally {
      await cleanup.run()
    }
  })
}

// ── documentation targets ────────────────────────────────────────────────────────────────────────────────────

/**
 * A domain below `.example` that differs per test: the fixtures DNS (SCANTOR_OPT_OUT_DNS_SERVERS) answers NXDOMAIN, so
 * an opt-out of it never covers an address.
 */
export function exampleDomain(prefix = 'oo'): string {
  return `${unique(prefix)}.example`
}

/** Addresses the fixtures use (DNS zone, RIPEstat fake), which a random documentation address avoids. */
const FIXTURE_ADDRESSES = new Set(['192.0.2.10', '192.0.2.11', '198.51.100.77', '198.51.100.78'])

/** A random address of 198.51.100.0/24 (TEST-NET-2) outside the fixtures' addresses. */
export function docIpv4(): string {
  for (;;) {
    const address = `198.51.100.${randomInt(100, 200)}`
    if (!FIXTURE_ADDRESSES.has(address)) return address
  }
}

/** A random IPv6 documentation address as `input` (upper case, uncompressed) and its canonical form (RFC 5952). */
export function docIpv6(): { input: string; canonical: string } {
  const group = randomInt(0x1000, 0xffff).toString(16)
  const host = randomInt(0x1000, 0xffff).toString(16)
  return { input: `2001:DB8:${group.toUpperCase()}:0:0:0:0:${host.toUpperCase()}`, canonical: `2001:db8:${group}::${host}` }
}

// ── waits ────────────────────────────────────────────────────────────────────────────────────────────────────

/** Polls getOptOutBlocklist (with the lists when `prefixes`) until `accept` holds; returns that blocklist. */
export function waitForBlocklist(
  adminApi: ApiClient,
  what: string,
  accept: (blocklist: OptOutBlocklist) => boolean,
  options: { prefixes?: boolean; timeoutMs?: number } = {},
): Promise<OptOutBlocklist> {
  return waitFor(
    `the opt-out blocklist: ${what}`,
    async () => ok(await getOptOutBlocklist(adminApi, options.prefixes ? { prefixes: true } : {}), 'getOptOutBlocklist'),
    accept,
    { timeoutMs: options.timeoutMs ?? 120_000, intervalMs: 1000 },
  )
}

/** Polls getOptOut until `accept` holds for the opt-out; returns it. */
export function waitForOptOut(adminApi: ApiClient, optOutId: string, what: string, accept: (optOut: OptOut) => boolean, timeoutMs = 120_000): Promise<OptOut> {
  return waitFor(`opt-out ${optOutId}: ${what}`, async () => ok(await getOptOut(adminApi, optOutId), 'getOptOut'), accept, { timeoutMs, intervalMs: 1000 })
}

/** Polls getOptOutRequest until every target has a preview; returns the request. */
export function waitForPreviews(adminApi: ApiClient, optOutRequestId: string, timeoutMs = 120_000): Promise<OptOutRequest> {
  return waitFor(
    `previews of opt-out request ${optOutRequestId}`,
    async () => ok(await getOptOutRequest(adminApi, optOutRequestId), 'getOptOutRequest'),
    (request) => request.targets.every((target) => target.preview !== null),
    { timeoutMs, intervalMs: 1000 },
  )
}

/** The shared nodes of the test stack, which every enforcement check waits for. */
export const SHARED_NODES = ['builtin', 'remote-1'] as const

/**
 * Waits until the blocklist reached `accept` and both shared nodes enforce it and report its newest revision
 * (`enforcing` and `current`), or, for an empty list, removed their table (`disabled`); returns that blocklist.
 */
export function waitForEnforcement(
  adminApi: ApiClient,
  what: string,
  accept: (blocklist: OptOutBlocklist) => boolean = () => true,
  timeoutMs = 180_000,
): Promise<OptOutBlocklist> {
  return waitForBlocklist(
    adminApi,
    `${what}, enforced by ${SHARED_NODES.join(' and ')}`,
    (blocklist) =>
      accept(blocklist) &&
      SHARED_NODES.every((name) => {
        const node = blocklist.nodes.find((candidate) => candidate.name === name)
        return node !== undefined && node.enforcing && (node.current || (blocklist.empty && node.optOut?.state === 'disabled'))
      }),
    { timeoutMs, prefixes: true },
  )
}

// ── white-box: the blocklist meta document ───────────────────────────────────────────────────────────────────

/** Evaluates JavaScript against the stack's database as the root user. */
function mongoRoot(script: string): Promise<string> {
  return innerDocker.mongosh(script, { as: 'root' })
}

/**
 * Lets the next opt-out request record `optOut.requested` at once: the event is recorded at most once per 15 min
 * (`lastRequestEventAt` of the blocklist meta document), and other specs submit requests too.
 */
export async function clearRequestEventThrottle(): Promise<void> {
  await mongoRoot(`db.meta.updateOne({ _id: 'optOutBlocklist' }, { $set: { lastRequestEventAt: null } })`)
}

/** When `optOut.requested` was last recorded (ISO), or null. */
export async function lastRequestEventAt(): Promise<string | null> {
  const out = await mongoRoot(
    `const m = db.meta.findOne({ _id: 'optOutBlocklist' }); print(m && m.lastRequestEventAt ? m.lastRequestEventAt.toISOString() : 'null')`,
  )
  return out === 'null' ? null : out
}

/**
 * Sets `requiredRevision` of the blocklist meta document and returns the previous value. Only the revision the nodes
 * must enforce changes, not the list: no daemon fetches anything, so no node enforces a required revision above the
 * compiled one, which is how the test-run gate is made to wait on the stack's real built-in node.
 */
export async function setRequiredRevision(value: number | null): Promise<number | null> {
  const out = await mongoRoot(
    `const m = db.meta.findOneAndUpdate({ _id: 'optOutBlocklist' }, { $set: { requiredRevision: ${JSON.stringify(value)} } }); print(JSON.stringify(m ? m.requiredRevision : null))`,
  )
  return JSON.parse(out) as number | null
}

/**
 * Waits until the blocklist was compiled from every change of the opt-out list (`compiledEntriesRev` caught up with
 * `entriesRev` of the blocklist meta document; a missing document has no changes).
 */
export async function waitForCompiledList(timeoutMs = 180_000): Promise<void> {
  await waitFor(
    'the opt-out list compiled',
    async () =>
      JSON.parse(
        await mongoRoot(
          `const m = db.meta.findOne({ _id: 'optOutBlocklist' }, { entriesRev: 1, compiledEntriesRev: 1 }); print(JSON.stringify(m ? { entries: m.entriesRev, compiled: m.compiledEntriesRev } : null))`,
        ),
      ) as { entries: number; compiled: number } | null,
    (revs) => revs === null || revs.entries === revs.compiled,
    { timeoutMs, intervalMs: 1000 },
  )
}

/** Inserts documents into a collection of the stack's database (EJSON, so `{$date: …}` becomes a Date). */
export async function insertDocuments(collection: string, documents: Record<string, unknown>[]): Promise<void> {
  await mongoRoot(`db.getCollection(${JSON.stringify(collection)}).insertMany(EJSON.parse(${JSON.stringify(JSON.stringify(documents))}))`)
}

/** Sets fields of one opt-out in the stack's database (EJSON). */
export async function setOptOutFields(optOutId: string, fields: Record<string, unknown>): Promise<void> {
  await mongoRoot(`db.optOuts.updateOne({ _id: ${JSON.stringify(optOutId)} }, { $set: EJSON.parse(${JSON.stringify(JSON.stringify(fields))}) })`)
}

// ── the domain list and the node resolvers ───────────────────────────────────────────────────────────────────

/**
 * Runs `fn`, which may change the opt-out domain list (create, update, approve or delete opt-outs of the stack), while
 * no spec relies on a node resolver's identity (helpers/singletons.ts): every change replaces the resolver of every
 * node. The hold ends once the list was compiled from every change, so the nodes' replacements follow at once.
 */
export function withDomainListChange<T>(fn: () => Promise<T>): Promise<T> {
  return holdDomainList('shared', async () => {
    try {
      return await fn()
    } finally {
      await waitForCompiledList()
    }
  })
}

/**
 * Runs `fn` while nobody changes the opt-out domain list, once the list was compiled from every earlier change: the
 * node resolvers keep their spec hash and container, unless `fn` replaces them itself. A node may still be replacing
 * its resolver for the last change: helpers/node-resolver.ts settledResolver waits for that.
 */
export function withQuietDomainList<T>(fn: () => Promise<T>): Promise<T> {
  return holdDomainList('exclusive', async () => {
    await waitForCompiledList()
    return fn()
  })
}

/**
 * The body of a fixture that holds the domain list shared for a whole test (withDomainListChange), for specs that change
 * it without the `optOuts` fixture: `base.extend<{ domainListChange: void }>({ domainListChange:
 * [domainListChangeFixture, { auto: true }] })`.
 */
export async function domainListChangeFixture({}, use: (value: void) => Promise<void>): Promise<void> {
  await withDomainListChange(() => use())
}

/**
 * The body of a fixture that holds the domain list quiet for a whole test (withQuietDomainList), for specs that rely on
 * a node resolver's identity: `base.extend<{ quietDomainList: void }>({ quietDomainList: [quietDomainListFixture,
 * { auto: true }] })`.
 */
export async function quietDomainListFixture({}, use: (value: void) => Promise<void>): Promise<void> {
  await withQuietDomainList(() => use())
}

// ── serial address coverage ──────────────────────────────────────────────────────────────────────────────────

/**
 * Runs `fn` while no other test adds or removes address coverage (the specs of tests/optouts/): their assertions on
 * revisions, requiredRevision, gating and the nodes' tables would see each other's opt-outs. The `optouts` project runs
 * on one worker; the lock (helpers/file-lock.ts) keeps the tests of concurrent `just test-exec` runs against one
 * kept-alive stack apart. `cleanup` runs before the lock is released, so the next test starts without this one's
 * opt-outs. The lock of a worker that died, or stopped refreshing it for 15 s, is taken over.
 */
export function withAddressCoverage<T>(cleanup: OptOutCleanup, fn: () => Promise<T>, timeoutMs = 1_200_000): Promise<T> {
  const lock = join(env.paths.auth, 'opt-outs', 'address-coverage.lock')
  return withFileLock(lock, { name: 'address-coverage', waitMs: timeoutMs, staleMs: 15_000, pollMs: [500, 500] }, async () => {
    try {
      return await fn()
    } finally {
      await cleanup.run()
    }
  })
}

// ── the nodes' opt-out tables ────────────────────────────────────────────────────────────────────────────────

/** The table of the opt-out list in a node host's network namespace (docs/nodes.md §9.3). */
export const OPT_OUT_TABLE = ['list', 'table', 'inet', 'scantor_optout']

/** `nft list table inet scantor_optout` on a shared node's host (a host-network container of the scantor image). */
export async function readOptOutTable(where: 'builtin' | 'remote'): Promise<{ exists: boolean; text: string }> {
  const name = unique('scantor-test-nft')
  const flags = ['run', '--rm', '--name', name, '--label', 'scantor.test=true', '--network', 'host', '--cap-drop', 'ALL', '--cap-add', 'NET_ADMIN']
  let result: ExecResult
  if (where === 'builtin') {
    result = await docker([...flags, '--entrypoint', 'nft', await containerImage(CONTAINERS.node), ...OPT_OUT_TABLE], { allowFailure: true })
  } else {
    const image = (await innerDocker.remote(['inspect', '--format', '{{.Config.Image}}', 'scantor-node'])).stdout.trim()
    result = await innerDocker.remote([...flags, '--entrypoint', 'nft', image, ...OPT_OUT_TABLE], { allowFailure: true })
  }
  if (result.exitCode === 0) return { exists: true, text: result.stdout }
  if (/No such file or directory|does not exist/i.test(result.stderr)) return { exists: false, text: '' }
  throw new Error(`nft list table on ${where} exited with ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim()}`)
}

/** The elements of a set of the table (`a`, `a-b`), in their listed order. */
export function setElements(table: string, set: string): string[] {
  const block = new RegExp(`set ${set} \\{([\\s\\S]*?)\\n\\s*\\}`).exec(table)?.[1] ?? ''
  const elements = /elements = \{([\s\S]*?)\}/.exec(block)?.[1] ?? ''
  return elements
    .split(',')
    .map((element) => element.trim())
    .filter(Boolean)
}

/** The packets counted by the reject rule of a family (`ip daddr @v4 … counter packets <n> …`). */
export function rejectCounter(table: string, family: 'v4' | 'v6'): number {
  const rule = family === 'v4' ? /ip daddr @v4 ip daddr != @exempt4 counter packets (\d+)/ : /ip6 daddr @v6 ip6 daddr != @exempt6 counter packets (\d+)/
  const match = rule.exec(table)
  if (!match) throw new Error(`the ${family} reject rule is missing:\n${table}`)
  return Number(match[1])
}

// ── a container on scantor-sandbox ───────────────────────────────────────────────────────────────────────────

/**
 * The status of a form POST that a throwaway container on scantor-sandbox (the network of master workers and editors)
 * sends straight to the disclaimer listener (`orchestrator:3002`) with the disclaimer host (busybox wget).
 */
export async function formStatusFromSandbox(targets: string): Promise<number> {
  const args = [
    ...['run', '--rm', '--name', unique('scantor-test-sandbox-form'), '--label', 'scantor.test=true', '--network', 'scantor-sandbox'],
    ...['--entrypoint', 'wget', await containerImage(CONTAINERS.node)],
    ...['-q', '-S', '-O', '/dev/null', '-T', '20', '--header', `Host: ${disclaimerHost()}`, '--post-data', `targets=${encodeURIComponent(targets)}`],
    'http://orchestrator:3002/opt-out',
  ]
  const result = await docker(args, { allowFailure: true })
  const match = /HTTP\/1\.[01] (\d{3})/.exec(`${result.stderr}\n${result.stdout}`)
  if (!match) throw new Error(`no answer from orchestrator:3002: ${result.stderr.trim() || result.stdout.trim()}`)
  return Number(match[1])
}
