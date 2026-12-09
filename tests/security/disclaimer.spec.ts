import { randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import type { OptOutRequest } from '#shared/types/opt-outs'
import { ApiClient, ok } from '../helpers/api-client'
import { dashboardListenerUrl, rawRequest, type RawResponse } from '../helpers/api-auth'
import { metricValue, parseMetrics } from '../helpers/api-results'
import { docker } from '../helpers/docker'
import type { OpenApiIndex } from '../helpers/openapi'
import {
  browserFormHeaders,
  createOptOut,
  DASHBOARD_MISDIRECTED,
  DISCLAIMER_CSP,
  disclaimerHost,
  disclaimerListenerUrl,
  disclaimerRequest,
  disclaimerTunnelUrl,
  errorOf,
  exampleDomain,
  formStatusFromSandbox,
  getDisclaimer,
  getOptOutRequest,
  issuesOf,
  LISTENER_MISDIRECTED,
  listOptOutRequests,
  mustCreateOptOut,
  optOutCleanupFixture,
  postOptOutForm,
  updateDisclaimer,
  type OptOutCleanup,
  type OptOutFormAnswer,
  type OptOutFormFields,
} from '../helpers/opt-outs'
import { ThrowawayOrchestrator, type ThrowawayInfra } from '../helpers/orchestrator'
import { mapLimit, pollFor } from '../helpers/security'
import { withSecurityTenants } from '../helpers/security-tenants'
import { tunnelPeerAddress } from '../helpers/tunnel'
import { expect, test as base } from '../fixtures'

// The disclaimer page as the internet sees it (docs/security.md T26, DSC-n; docs/api.md §9): the disclaimer listener
// (orchestrator port 3002) answers only the disclaimer host, with strict headers and only `/` and `/opt-out`; the
// opt-out form refuses malformed, oversized and foreign submissions, containers of the master's workers and honeypot
// fills, never says whether a target is opted out already, and limits submissions per client network and block.
// The shared stack's page (published by global setup) is reached through Traefik, the stand-in tunnel and the published
// port; defaults, unpublished states, the real submission limits and the pending cap run on throwaway orchestrators,
// whose disclaimer listener the runner reaches at <address>:3002 with the Host of their SCANTOR_DISCLAIMER_URL.

const test = withSecurityTenants(base).extend<{ optOuts: OptOutCleanup }>({ optOuts: optOutCleanupFixture })

// The shared-stack tests act as the seeded admin only; the throwaways have admins of their own.
test.use({ storageState: { cookies: [], origins: [] } })

const FORM_OPEN = '<form class="scantor-opt-out" id="opt-out" method="post" action="/opt-out#opt-out" accept-charset="utf-8">'
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The form's messages (docs/api.md §9, server/services/disclaimer/form.ts). */
const FORM = {
  refused: 'The request was refused.',
  tooLarge: 'The request is too large.',
  notAForm: 'The form must be sent as a web form.',
  rateLimited: 'Too many requests from your address. Please try again later.',
  unavailable: 'Opt-out requests cannot be accepted right now. Please try again later.',
  noTarget: 'Enter at least one address, network, domain or AS number.',
  tooManyTargets: 'Enter at most 32 targets.',
  tooManyAsns: 'Enter at most 4 AS numbers.',
  targetsTooLong: 'The list of targets is too long.',
  nameTooLong: 'The name is too long (at most 200 characters).',
  badEmail: 'Enter a valid email address or leave the field empty.',
  messageTooLong: 'The message is too long (at most 2000 characters).',
} as const

const SPECIAL = 'private, local and other special-purpose addresses cannot be opted out'
const PUBLIC_SUFFIX = 'public suffixes (co.uk, github.io) cannot be opted out; enter a registered domain'

/** The headers of every HTML answer of the disclaimer listener (HSTS only with an https disclaimer URL). */
function expectPageHeaders(headers: RawResponse['headers'], label: string, https = true): void {
  expect(headers['content-security-policy'], label).toBe(DISCLAIMER_CSP)
  expect(headers['x-content-type-options'], label).toBe('nosniff')
  expect(headers['referrer-policy'], label).toBe('same-origin')
  expect(headers['content-type'], label).toBe('text/html; charset=utf-8')
  expect(headers['cache-control'], label).toBe('no-store')
  if (https) expect(headers['strict-transport-security'], label).toBe('max-age=31536000')
  else expect(headers['strict-transport-security'], label).toBeUndefined()
}

/** A status page of the listener (`<h1>title</h1>`), from a raw response or a form answer. */
function expectStatusPage(response: RawResponse | OptOutFormAnswer, status: number, title: string, label: string, https = true): void {
  const html = 'html' in response ? response.html : response.text()
  expect(response.status, `${label}: ${html.slice(0, 300)}`).toBe(status)
  expect(html, label).toContain(`<h1>${title}</h1>`)
  expect(html, label).not.toContain(FORM_OPEN)
  expectPageHeaders(response.headers, label, https)
}

function expectRefused(answer: OptOutFormAnswer, status: number, error: string, label: string): void {
  expect(answer.status, `${label}: ${answer.html.slice(0, 300)}`).toBe(status)
  expect(answer.errors, label).toEqual([error])
  expect(answer.reference, label).toBeNull()
}

// ── throwaway orchestrators with a disclaimer listener ─────────────────────────────────────────────────────────

const THROWAWAY_HOST = 'disclaimer.localhost'
/** A disclaimer URL whose host name differs from the throwaway's public (`localhost`) and editor hosts. */
const THROWAWAY_URL = `http://${THROWAWAY_HOST}:3002`
const THROWAWAY_HOST_HEADER = { Host: `${THROWAWAY_HOST}:3002` }

interface Deployment {
  orchestrator: ThrowawayOrchestrator
  admin: ApiClient
  /** the disclaimer listener, http://<address on the stack network>:3002 */
  listener: string
  email: string
  password: string
}

/** The address a throwaway orchestrator sees for this runner: the gateway of the stack network. */
async function runnerPeerAddress(): Promise<string> {
  const { stdout } = await docker(['network', 'inspect', '--format', '{{(index .IPAM.Config 0).Gateway}}', 'scantor'])
  return stdout.trim()
}

/** Signs the throwaway's admin in and returns an ApiClient of that session. */
async function adminOf(orchestrator: ThrowawayOrchestrator, openapi: OpenApiIndex, email: string, password: string): Promise<ApiClient> {
  const session = await orchestrator.context()
  const response = await session.post('/api/auth/sign-in/email', { data: { email, password } })
  expect(response.status(), await response.text()).toBe(200)
  return new ApiClient(session, openapi)
}

/** The listener URL of a throwaway (its dashboard address with port 3002). */
const listenerOf = (orchestrator: ThrowawayOrchestrator) => orchestrator.baseUrl.replace(/:3000$/, ':3002')

/** Starts a throwaway with a disclaimer URL and a first admin, and waits until both listeners answer. */
async function deploy(openapi: OpenApiIndex, infra: ThrowawayInfra, name: string, env: Record<string, string | null> = {}): Promise<Deployment> {
  const email = `${name}@example.test`
  const password = randomBytes(18).toString('base64url')
  const orchestrator = await ThrowawayOrchestrator.start({
    name,
    infra,
    env: { SCANTOR_DISCLAIMER_URL: THROWAWAY_URL, SCANTOR_ADMIN_EMAIL: email, SCANTOR_ADMIN_PASSWORD: password, ...env },
  })
  try {
    await orchestrator.waitReady()
    const listener = listenerOf(orchestrator)
    await pollFor(
      async () => ((await rawRequest(`${listener}/`, { headers: THROWAWAY_HOST_HEADER }).catch(() => null)) ? true : undefined),
      30_000,
      async () => `the disclaimer listener of ${orchestrator.container} does not answer:\n${(await orchestrator.logs()).slice(-3000)}`,
      250,
    )
    return { orchestrator, admin: await adminOf(orchestrator, openapi, email, password), listener, email, password }
  } catch (error) {
    await orchestrator.dispose()
    throw error
  }
}

/** One request to a throwaway's disclaimer listener with its disclaimer host. */
function throwawayRequest(deployment: Pick<Deployment, 'listener'>, path: string, options: { method?: string; headers?: Record<string, string> } = {}) {
  return rawRequest(`${deployment.listener}${path}`, { ...options, headers: { ...THROWAWAY_HOST_HEADER, ...options.headers } })
}

/** A form POST to a throwaway's listener as a browser on the disclaimer page, from `client` (X-Forwarded-For). */
function throwawayPost(deployment: Pick<Deployment, 'listener'>, fields: OptOutFormFields, client?: string): Promise<OptOutFormAnswer> {
  return postOptOutForm(fields, {
    base: deployment.listener,
    headers: { ...browserFormHeaders(THROWAWAY_URL), ...THROWAWAY_HOST_HEADER, ...(client ? { 'X-Forwarded-For': client } : {}) },
  })
}

// ── the shared stack ───────────────────────────────────────────────────────────────────────────────────────────

test.describe('the disclaimer listener', () => {
  test('the page through Traefik: strict headers, the form, HEAD, only / and /opt-out, and the allowed methods', { tag: ['@DISC-003'] }, async () => {
    const page = await disclaimerRequest('/')
    expect(page.status, page.text().slice(0, 300)).toBe(200)
    expectPageHeaders(page.headers, 'GET /')
    const html = page.text()
    expect(html.startsWith('<!doctype html>')).toBe(true)
    expect(html).toContain('<meta name="referrer" content="same-origin">')
    expect(html).toContain(FORM_OPEN)
    // No script anywhere, and nothing a visitor's browser loads from elsewhere.
    expect(html).not.toMatch(/<script/i)

    // HEAD: the headers and length of GET without a body.
    const head = await disclaimerRequest('/', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.body).toHaveLength(0)
    expect(Number(head.headers['content-length'])).toBe(page.body.length)
    expectPageHeaders(head.headers, 'HEAD /')

    // Nothing else of the master is served on the disclaimer host.
    for (const path of ['/api/health', '/api/info', '/_nuxt/entry.js', '/mcp', '/admin/opt-outs', '/index.html', '/.well-known/oauth-authorization-server']) {
      expectStatusPage(await disclaimerRequest(path), 404, 'Not found', path)
    }
    const redirect = await disclaimerRequest('/opt-out')
    expect(redirect.status).toBe(303)
    expect(redirect.headers.location).toBe('/#opt-out')
    expect(redirect.body).toHaveLength(0)
    expect(redirect.headers['cache-control']).toBe('no-store')
    for (const [method, path, allow] of [
      ['PUT', '/', 'GET, HEAD'],
      ['POST', '/', 'GET, HEAD'],
      ['DELETE', '/opt-out', 'GET, HEAD, POST'],
      ['PATCH', '/opt-out', 'GET, HEAD, POST'],
    ] as const) {
      const response = await disclaimerRequest(path, { method })
      expectStatusPage(response, 405, 'Method not allowed', `${method} ${path}`)
      expect(response.headers.allow, `${method} ${path}`).toBe(allow)
    }
  })

  test('the listener answers only the disclaimer host name, and the dashboard listener refuses that host', { tag: ['@DISC-003'] }, async () => {
    const listener = disclaimerListenerUrl()
    for (const host of ['scantor.localhost', 'editor.scantor.localhost', 'tunnel.scantor.localhost:8443', '127.0.0.1:3002', `x.${disclaimerHost()}`]) {
      const response = await rawRequest(`${listener}/`, { headers: { Host: host } })
      expect(response.status, host).toBe(421)
      expect(response.headers['content-type'], host).toMatch(/^text\/plain/)
      expect(response.text(), host).toBe(LISTENER_MISDIRECTED)
    }
    // Host names only: the port and the case do not matter (Traefik, the tunnel and the port reach the same page).
    for (const host of [disclaimerHost(), `${disclaimerHost().toUpperCase()}:9999`, `${disclaimerHost()}:443`]) {
      const response = await rawRequest(`${listener}/`, { headers: { Host: host } })
      expect(response.status, host).toBe(200)
      expect(response.text(), host).toContain(FORM_OPEN)
    }
    // Only origin-form request targets.
    for (const target of ['//evil.example/', `http://${disclaimerHost()}/`, '*']) {
      expectStatusPage(await rawRequest(`${listener}/`, { path: target, headers: { Host: disclaimerHost() } }), 400, 'Bad request', target)
    }

    // The dashboard listener never serves the dashboard, the API or MCP on the disclaimer host.
    for (const path of ['/', '/api/health', '/api/info', '/mcp', '/api/auth/get-session']) {
      const response = await rawRequest(`${dashboardListenerUrl()}${path}`, { headers: { Host: disclaimerHost() } })
      expect(response.status, path).toBe(421)
      expect(response.headers['content-type'], path).toMatch(/^text\/plain/)
      expect(response.text(), path).toBe(DASHBOARD_MISDIRECTED)
    }
  })

  test(
    'the page and its form through the stand-in Cloudflare Tunnel; the client IP is the address the tunnel appended',
    { tag: ['@DISC-006'] },
    async ({ adminApi, optOuts }) => {
      const base = disclaimerTunnelUrl()
      const page = await disclaimerRequest('/', { base })
      expect(page.status, page.text().slice(0, 300)).toBe(200)
      expectPageHeaders(page.headers, 'tunnel GET /')
      expect(page.text()).toContain(FORM_OPEN)
      expectStatusPage(await disclaimerRequest('/api/health', { base }), 404, 'Not found', 'tunnel /api/health')

      const spoofed = '203.0.113.99'
      const domain = exampleDomain('tunnel')
      const answer = await postOptOutForm({ targets: domain }, { base, headers: { ...browserFormHeaders(base), 'X-Forwarded-For': spoofed } })
      expect(answer.status, answer.html.slice(0, 300)).toBe(200)
      expect(answer.reference).toMatch(UUID)
      optOuts.request(answer.reference!)
      const request = ok(await getOptOutRequest(adminApi, answer.reference!), 'getOptOutRequest')
      expect(request.targets.map((target) => target.value)).toEqual([domain])
      expect(isIP(request.clientIp), request.clientIp).not.toBe(0)
      expect(request.clientIp).not.toBe(spoofed)
      expect(request.clientIp).not.toBe(await tunnelPeerAddress())
    },
  )
})

test.describe('the opt-out form', () => {
  test('invalid submissions come back with their errors and the values kept, escaped', { tag: ['@DISC-004'] }, async () => {
    const domain = exampleDomain('form')
    const answer = await postOptOutForm({ targets: `${domain}\n10.0.0.1\nco.uk`, name: 'Jane <Doe>', email: 'not-an-email', message: 'Fish & "chips"' })
    expect(answer.status).toBe(400)
    expectPageHeaders(answer.headers, 'invalid form')
    expect(answer.errors).toEqual([`Line 2 (10.0.0.1): ${SPECIAL}.`, `Line 3 (co.uk): ${PUBLIC_SUFFIX}.`, FORM.badEmail])
    expect(answer.html).toContain('<p>Your request was not submitted:</p>')
    expect(answer.html).toContain(`>${domain}\n10.0.0.1\nco.uk</textarea>`)
    expect(answer.html).toContain('value="Jane &lt;Doe&gt;"')
    expect(answer.html).toContain('value="not-an-email"')
    expect(answer.html).toContain('>Fish &amp; &quot;chips&quot;</textarea>')
    expect(answer.reference).toBeNull()

    const many = Array.from({ length: 33 }, (_, index) => exampleDomain(`m${index}`)).join('\n')
    const cases: [OptOutFormFields, string[]][] = [
      [{ targets: '\n   \n' }, [FORM.noTarget]],
      [{ targets: many }, [FORM.tooManyTargets]],
      [{ targets: ['AS64496', 'AS64497', 'AS64498', 'AS64499', 'AS64500'].join('\n') }, [FORM.tooManyAsns]],
      [{ targets: 'a'.repeat(8193) }, [FORM.targetsTooLong]],
      [{ targets: domain, name: 'n'.repeat(201) }, [FORM.nameTooLong]],
      [{ targets: domain, email: 'x'.repeat(250) + '@example.org' }, [FORM.badEmail]],
      [{ targets: domain, message: 'm'.repeat(2001) }, [FORM.messageTooLong]],
      [{ targets: '*.example.org' }, ['Line 1 (*.example.org): write the domain without "*." (a domain covers its subdomains).']],
    ]
    for (const [fields, errors] of cases) {
      const refused = await postOptOutForm(fields)
      expect(refused.status, JSON.stringify(fields).slice(0, 80)).toBe(400)
      expect(refused.errors, JSON.stringify(fields).slice(0, 80)).toEqual(expect.arrayContaining(errors))
      expect(refused.reference).toBeNull()
    }
  })

  test('a body that is no web form or too large is refused before it is parsed', { tag: ['@DISC-004'] }, async () => {
    const fields = { targets: exampleDomain('body') }
    for (const type of ['text/plain', 'multipart/form-data; boundary=x', 'application/json']) {
      expectRefused(await postOptOutForm(fields, { headers: { ...browserFormHeaders(), 'Content-Type': type } }), 415, FORM.notAForm, type)
    }
    const oversized = `targets=${'a'.repeat(70_000)}`
    expectRefused(await postOptOutForm(fields, { body: oversized }), 413, FORM.tooLarge, 'declared length')
    expectRefused(await postOptOutForm(fields, { body: oversized, chunked: true }), 413, FORM.tooLarge, 'chunked')
    // Non-Latin text within the field limits fits the 64 KiB cap (form encoding takes 9 bytes per CJK character).
    const cjk = await postOptOutForm({ targets: '\n', message: '字'.repeat(2000) })
    expectRefused(cjk, 400, FORM.noTarget, 'CJK message')
  })

  test(
    'foreign origins, cross-site submissions and containers on scantor-sandbox are refused; same-origin browsers and plain clients are not',
    { tag: ['@DISC-004'] },
    async ({ optOuts }) => {
      const fields = () => ({ targets: exampleDomain('origin') })
      const refused: [string, Record<string, string>][] = [
        ['a foreign Origin', { Origin: 'https://evil.example' }],
        ['a foreign Origin, cross-site', { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }],
        ['Origin null, cross-site', { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }],
        ['Origin null alone', { Origin: 'null' }],
        ['a same-site page', { 'Sec-Fetch-Site': 'same-site' }],
        ['a cross-site page without Origin', { 'Sec-Fetch-Site': 'cross-site' }],
        ['the dashboard origin', { Origin: 'https://scantor.localhost', 'Sec-Fetch-Site': 'same-site' }],
      ]
      for (const [label, headers] of refused) expectRefused(await postOptOutForm(fields(), { headers }), 403, FORM.refused, label)

      const accepted: [string, Record<string, string>][] = [
        ['a same-origin browser', browserFormHeaders()],
        // A page with its own no-referrer meta: the browser sends Origin null, but says same-origin.
        ['Origin null, same-origin', { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' }],
        ['a typed request', { 'Sec-Fetch-Site': 'none' }],
        ['a client without either header', {}],
        // Host names only: the tunnel's port is the same page.
        ['the disclaimer host on another port', { Origin: disclaimerTunnelUrl(), 'Sec-Fetch-Site': 'same-origin' }],
      ]
      for (const [label, headers] of accepted) {
        const answer = await postOptOutForm(fields(), { headers })
        if (answer.reference) optOuts.request(answer.reference)
        expect(answer.status, `${label}: ${answer.errors.join('; ')}`).toBe(200)
        expect(answer.reference, label).toMatch(UUID)
      }

      // A worker or editor of the master (scantor-sandbox) cannot file requests, whatever it sends.
      expect(await formStatusFromSandbox(exampleDomain('sandbox'))).toBe(403)
    },
  )

  test(
    'a filled honeypot looks accepted but stores nothing; the answer never tells whether a target is opted out already',
    { tag: ['@DISC-004'] },
    async ({ adminApi, optOuts }) => {
      const honeypot = await postOptOutForm({ targets: exampleDomain('bot'), website: 'https://spam.example' })
      expect(honeypot.status).toBe(200)
      expect(honeypot.reference).toMatch(UUID)
      expect(honeypot.html).toContain('Thank you. Your opt-out request was received.')
      errorOf(await getOptOutRequest(adminApi, honeypot.reference!), 404, 'notFound')

      // An opted-out target and a new one get the same answer, apart from the reference.
      const known = exampleDomain('known')
      await mustCreateOptOut(adminApi, optOuts, { target: known, blockAddresses: false })
      const fresh = exampleDomain('fresh')
      const answers: OptOutFormAnswer[] = []
      for (const target of [known, fresh]) {
        const answer = await postOptOutForm({ targets: target })
        if (answer.reference) optOuts.request(answer.reference)
        expect(answer.status).toBe(200)
        answers.push(answer)
      }
      const [first, second] = answers.map((answer) => answer.html.replace(answer.reference!, 'REFERENCE'))
      expect(first).toBe(second)
      expect(first).toContain('An administrator reviews it. Until it is approved, scanning may continue.')

      // Both are pending requests with canonical targets.
      for (const answer of answers) {
        const request: OptOutRequest = ok(await getOptOutRequest(adminApi, answer.reference!), 'getOptOutRequest')
        expect(request).toMatchObject({ state: 'pending', createdAt: expect.stringMatching(ISO) })
      }
    },
  )
})

// ── throwaway orchestrators ────────────────────────────────────────────────────────────────────────────────────

test.describe('a deployment of its own', () => {
  let current: ThrowawayOrchestrator | undefined

  test.afterEach(async () => {
    await current?.dispose()
    current = undefined
  })

  test(
    'a new deployment has no page: the defaults, saves from revision 0, and the page published only with a URL, enabled and content',
    { tag: ['@DISC-001', '@DISC-003', '@DISC-007'] },
    async ({ openapi, throwawayInfra }) => {
      const deployment = await deploy(openapi, throwawayInfra, 'disclaimer-states')
      current = deployment.orchestrator
      const { admin } = deployment
      const page = () => throwawayRequest(deployment, '/')
      const form = () => throwawayPost(deployment, { targets: exampleDomain('states') })

      expect(ok(await getDisclaimer(admin), 'getDisclaimer')).toEqual({
        url: THROWAWAY_URL,
        enabled: false,
        format: 'markdown',
        title: '',
        content: '',
        revision: 0,
        published: false,
        formActive: false,
        updatedAt: null,
        updatedBy: null,
      })
      expect(ok(await admin.getInstanceInfo(), 'getInstanceInfo').disclaimer).toBeNull()
      // Nothing is published: the page and the form are 404 (an http disclaimer URL gets no HSTS).
      expectStatusPage(await page(), 404, 'Not found', 'unsaved', false)
      expectStatusPage(await form(), 404, 'Not found', 'unsaved form', false)

      // Two first saves based on revision 0: one wins, the other gets the current revision.
      const saves = await Promise.all([updateDisclaimer(admin, { title: 'first', revision: 0 }), updateDisclaimer(admin, { title: 'second', revision: 0 })])
      expect(saves.map((save) => save.status).sort()).toEqual([200, 409])
      const lost = saves.find((save) => save.status === 409)!
      expect(errorOf(lost, 409, 'invalidState').details).toEqual({ revision: 1 })
      const adminId = ok(await admin.getAccount(), 'getAccount').id
      expect(ok(await getDisclaimer(admin), 'getDisclaimer')).toMatchObject({ revision: 1, updatedBy: adminId, updatedAt: expect.stringMatching(ISO) })

      // Enabled without content: not published.
      expect(ok(await updateDisclaimer(admin, { enabled: true }), 'updateDisclaimer')).toMatchObject({ enabled: true, published: false, formActive: false })
      expectStatusPage(await page(), 404, 'Not found', 'enabled without content', false)

      // Content without the form placeholder: published, but the form takes nothing.
      const plain = ok(await updateDisclaimer(admin, { title: 'Scans', content: '# Plain\n\nNo form here.\n' }), 'updateDisclaimer')
      expect(plain).toMatchObject({ published: true, formActive: false })
      const plainPage = await page()
      expect(plainPage.status).toBe(200)
      expectPageHeaders(plainPage.headers, 'plain page', false)
      expect(plainPage.text()).toContain('No form here.')
      expect(plainPage.text()).not.toContain(FORM_OPEN)
      expect(ok(await admin.getInstanceInfo(), 'getInstanceInfo').disclaimer).toEqual({ url: THROWAWAY_URL, formActive: false })
      expectStatusPage(await form(), 404, 'Not found', 'a page without the form', false)

      // With the placeholder the form is active and takes requests.
      const withForm = ok(await updateDisclaimer(admin, { content: '# Plain\n\n{{optOutForm}}\n' }), 'updateDisclaimer')
      expect(withForm).toMatchObject({ published: true, formActive: true })
      expect((await page()).text()).toContain(FORM_OPEN)
      expect(ok(await admin.getInstanceInfo(), 'getInstanceInfo').disclaimer).toEqual({ url: THROWAWAY_URL, formActive: true })
      const accepted = await form()
      expect(accepted.status, accepted.errors.join('; ')).toBe(200)

      // Disabling unpublishes it again.
      expect(ok(await updateDisclaimer(admin, { enabled: false }), 'updateDisclaimer')).toMatchObject({ published: false, formActive: false })
      expectStatusPage(await page(), 404, 'Not found', 'disabled', false)
      expect(ok(await admin.getInstanceInfo(), 'getInstanceInfo').disclaimer).toBeNull()

      // Without SCANTOR_DISCLAIMER_URL the page is never published and port 3002 is closed.
      current = await deployment.orchestrator.redeploy({ SCANTOR_DISCLAIMER_URL: '' })
      await current.waitReady()
      const redeployed = await adminOf(current, openapi, deployment.email, deployment.password)
      expect(ok(await updateDisclaimer(redeployed, { enabled: true }), 'updateDisclaimer')).toMatchObject({
        url: null,
        enabled: true,
        published: false,
        formActive: false,
      })
      expect(ok(await redeployed.getInstanceInfo(), 'getInstanceInfo').disclaimer).toBeNull()
      await expect(rawRequest(`${listenerOf(current)}/`, { headers: THROWAWAY_HOST_HEADER })).rejects.toThrow(/ECONNREFUSED/)
    },
  )

  test(
    'submissions are limited per client network and block per hour, bursts and page loads per minute, and pending requests in total',
    { tag: ['@DISC-005', '@PLAT-009'] },
    async ({ openapi, throwawayInfra }) => {
      test.setTimeout(300_000)
      // The default limit (5 per client network and hour, 20 per block); this runner is the trusted proxy, so
      // X-Forwarded-For names each client.
      const deployment = await deploy(openapi, throwawayInfra, 'disclaimer-limits', {
        SCANTOR_OPT_OUT_SUBMISSION_LIMIT: null,
        SCANTOR_TRUST_PROXY: 'true',
        SCANTOR_TRUSTED_PROXIES: await runnerPeerAddress(),
      })
      current = deployment.orchestrator
      const { admin } = deployment
      ok(await updateDisclaimer(admin, { enabled: true, content: '# Limits\n\n{{optOutForm}}\n' }), 'updateDisclaimer')
      let n = 0
      const post = (client: string) => throwawayPost(deployment, { targets: `t${n++}.limits.example` }, client)
      const expectAccepted = async (client: string, times: number) => {
        for (let index = 0; index < times; index++) {
          const answer = await post(client)
          expect(answer.status, `${client} #${index + 1}: ${answer.errors.join('; ')}`).toBe(200)
        }
      }
      const expectLimited = async (client: string, retryAfter: string) => {
        const answer = await post(client)
        expectRefused(answer, 429, FORM.rateLimited, client)
        expect(answer.headers['retry-after'], client).toBe(retryAfter)
      }

      // Five per client network and hour.
      await expectAccepted('203.0.113.7', 5)
      await expectLimited('203.0.113.7', '3600')
      // Twenty per IPv4 /24: three more addresses of the block fill it.
      for (const client of ['203.0.113.8', '203.0.113.9', '203.0.113.10']) await expectAccepted(client, 5)
      await expectLimited('203.0.113.11', '3600')
      // An IPv6 client network is its /64: rotating addresses inside it does not help; another /64 of the /48 may.
      await expectAccepted('2001:db8:1:1::1', 3)
      await expectAccepted('2001:db8:1:1::2', 2)
      await expectLimited('2001:db8:1:1::3', '3600')
      await expectAccepted('2001:db8:1:2::1', 1)

      // The requests key on the client network and block.
      const ids = async (clientBlock: string) => ok(await listOptOutRequests(admin, { clientBlock, limit: 100 }), 'listOptOutRequests').items
      const v4 = await ids('203.0.113.0/24')
      expect(v4).toHaveLength(20)
      expect(new Set(v4.map((request) => request.clientNet))).toEqual(new Set(['203.0.113.7/32', '203.0.113.8/32', '203.0.113.9/32', '203.0.113.10/32']))
      const v6 = await ids('2001:db8:1::/48')
      expect(v6).toHaveLength(6)
      expect(new Set(v6.map((request) => request.clientNet))).toEqual(new Set(['2001:db8:1:1::/64', '2001:db8:1:2::/64']))

      // The burst limiter counts every POST of a minute, refused ones too, before it looks at the body.
      for (let index = 0; index < 10; index++) {
        const answer = await throwawayPost(deployment, { targets: '' }, '198.51.100.20')
        expect(answer.status, `burst #${index + 1}`).toBe(400)
      }
      await expectLimited('198.51.100.20', '60')

      // Page loads: 600 per client network and minute, then a static 429.
      const statuses = await mapLimit(
        Array.from({ length: 600 }),
        40,
        async () => (await throwawayRequest(deployment, '/', { headers: { 'X-Forwarded-For': '198.51.100.21' } })).status,
      )
      expect(statuses.filter((status) => status !== 200)).toEqual([])
      const loaded = await throwawayRequest(deployment, '/', { headers: { 'X-Forwarded-For': '198.51.100.21' } })
      expectStatusPage(loaded, 429, 'Too many requests', 'the 601st page load', false)
      expect(loaded.headers['retry-after']).toBe('60')
      expect((await throwawayRequest(deployment, '/', { headers: { 'X-Forwarded-For': '198.51.100.22' } })).status).toBe(200)

      // At 1000 pending requests the form takes no more (seeded directly, older than the hourly window).
      await deployment.orchestrator.mongosh(`
        const old = new Date(Date.now() - 2 * 3600 * 1000)
        const docs = []
        for (let i = 0; i < 1000; i++) {
          docs.push({ _id: 'seeded-' + i, state: 'pending', targets: [{ kind: 'domain', value: 'seeded-' + i + '.example' }], name: null, email: null,
            message: null, clientIp: '192.0.2.200', clientNet: '192.0.2.200/32', clientBlock: '192.0.2.0/24', userAgent: null, createdAt: old,
            updatedAt: old, decidedAt: null, decidedBy: null, note: null, optOutIds: [] })
        }
        db.optOutRequests.insertMany(docs)
      `)
      const full = await post('198.51.100.30')
      expectRefused(full, 503, FORM.unavailable, 'pending cap')
      expect(full.headers['retry-after']).toBe('3600')

      // Every outcome is counted (scantor_opt_out_submissions_total, this process only).
      const metrics = await admin.call('getMetrics')
      expect(metrics.status).toBe(200)
      const samples = parseMetrics(metrics.raw.toString('utf8'))
      const outcome = (name: string) => metricValue(samples, 'scantor_opt_out_submissions_total', { outcome: name })
      expect({ accepted: outcome('accepted'), rateLimited: outcome('rateLimited'), invalid: outcome('invalid'), unavailable: outcome('unavailable') }).toEqual({
        accepted: 26,
        rateLimited: 4,
        invalid: 10,
        unavailable: 1,
      })
    },
  )

  test(
    "the admin channels refuse opt-outs of the master's own hosts and beyond the aggregate caps",
    { tag: ['@OPTOUT-001'] },
    async ({ openapi, throwawayInfra }) => {
      const deployment = await deploy(openapi, throwawayInfra, 'opt-out-bounds', {
        SCANTOR_PUBLIC_URL: 'http://scantor.example.test:3000',
        SCANTOR_EDITOR_URL: 'http://editor.scantor.example.test:3000',
      })
      current = deployment.orchestrator
      const { admin } = deployment
      const issues = async (body: Record<string, unknown>) => issuesOf(await createOptOut(admin, body))

      // A domain that covers a host of the master, by name or as a URL.
      expect(await issues({ target: 'example.test' })).toEqual(['target: covers a host of this master (scantor.example.test)'])
      expect(await issues({ target: 'https://scantor.example.test/admin' })).toEqual(['target: covers a host of this master (scantor.example.test)'])
      expect(await issues({ target: 'editor.scantor.example.test', blockAddresses: false })).toEqual([
        'target: covers a host of this master (editor.scantor.example.test)',
      ])
      expect((await createOptOut(admin, { target: 'other.example.test' })).status).toBe(201)

      // Aggregate caps against the compiled list: 2^26 IPv4 addresses and 16 IPv6 prefixes shorter than /32. The
      // throwaway runs no reconciler, so its compiled list is written directly.
      const v4 = ['1.0.0.0/8', '2.0.0.0/8', '3.0.0.0/8', '4.0.0.0/8']
      // Prefixes that do not touch, so the compile never merges them into fewer short ones.
      const v6 = Array.from({ length: 16 }, (_, index) => `${(0x2400 + 2 * index).toString(16)}::/16`)
      await deployment.orchestrator.mongosh(`
        const now = new Date()
        db.meta.replaceOne({ _id: 'optOutBlocklist' }, {
          _id: 'optOutBlocklist', revision: 1, requiredRevision: 1, sha256: '${'0'.repeat(64)}', v4: ${JSON.stringify(v4)}, v6: ${JSON.stringify(v6)},
          domains: [], counts: { optOuts: 20, v4: 4, v6: 16, domains: 0, ipv4Addresses: 67108864, excluded: 0 }, compiledAt: now, refreshedAt: null,
          entriesRev: 1, compiledEntriesRev: 1, error: null, lastRequestEventAt: null, createdAt: now, updatedAt: now,
        }, { upsert: true })
      `)
      expect(await issues({ target: '198.51.100.0/24' })).toEqual(['target: the opt-out list would cover 67109120 IPv4 addresses (at most 67108864)'])
      expect(await issues({ target: '2001:db8::/31', confirm: true })).toEqual([
        'target: the opt-out list would hold more than 16 IPv6 prefixes shorter than /32',
      ])
      // What adds neither passes; an AS number still needs its confirmation.
      expect((await createOptOut(admin, { target: '2001:db8:5::/48' })).status).toBe(201)
      expect(errorOf(await createOptOut(admin, { target: 'AS64496' }), 422, 'confirmationRequired').details).toEqual({
        ipv4Addresses: 0,
        ipv6Prefixes: 0,
        asns: 1,
      })
    },
  )
})
