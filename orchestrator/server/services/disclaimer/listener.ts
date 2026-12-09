import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { OPT_OUT_USER_AGENT_MAX_LENGTH } from '#shared/schemas/opt-outs'
import type { OptOutSubmissionOutcome } from '#shared/utils/enums'
import { clientNetworks } from '#shared/utils/ip'
import { readCappedBody } from '../../utils/capped-body'
import { computeClientIp } from '../../utils/client-ip'
import { ApiError } from '../../utils/errors'
import type { FailureLimiter } from '../../utils/failure-limiter'
import { comparableHostname } from '../../utils/hostname'
import { answerClientError } from '../../utils/http-listener'
import type { Logger } from '../../utils/logger'
import type { ProxyTrust } from '../../utils/trusted-proxy'
import type { submitOptOutRequest } from '../opt-outs/requests'
import { parseOptOutForm, type ParsedOptOutForm } from './form'
import { disclaimerHeaders, disclaimerHostname, hostnameOfHostHeader } from './headers'
import { cachedDisclaimerPage, type FormSlot, renderPreparedPage, renderStatusPage, STATUS_PAGES } from './render'
import type { DisclaimerState } from './settings'

/*
 * The disclaimer listener (docs/api.md §9, security.md DSC-1..DSC-9): a dedicated node:http server on container port
 * 3002, outside Nitro, that answers only the host name of SCANTOR_DISCLAIMER_URL (421 otherwise, any port) and serves
 * nothing but
 *   GET|HEAD /          the published disclaimer page (404 while unpublished), and
 *   POST /opt-out       a submission of the opt-out form (GET|HEAD /opt-out redirect to the form),
 * no /api, /mcp, /_nuxt or SPA. Every answer is a static status page or one substitution pass over the cached page
 * (render.ts). A submission passes, in this order and before any other work, the burst limiter of its client network,
 * the sandbox-peer and request-origin checks, the content type and the 64 KiB body cap, the form validation and the
 * honeypot, and then submitOptOutRequest (per-network and per-block hourly limits, the pending cap). Answers never say
 * whether a target is already opted out, and no form field is ever logged.
 */

export const DISCLAIMER_LISTENER_PORT = 3002
export const REQUEST_TIMEOUT_MS = 30_000
export const HEADERS_TIMEOUT_MS = 15_000
/** R27: form encoding of non-Latin text takes up to 9 bytes per character. */
export const FORM_BODY_LIMIT_BYTES = 65_536
/** How long the unread rest of a refused body is discarded before the connection is destroyed. */
const DISCARD_MS = 5_000

const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded'
const RATE_LIMITED = 'Too many requests from your address. Please try again later.'
const REFUSED = 'The request was refused.'
const UNAVAILABLE = 'Opt-out requests cannot be accepted right now. Please try again later.'

export interface DisclaimerListenerOptions {
  disclaimerUrl: string
  /** whether a socket peer is a trusted reverse proxy whose X-Forwarded-For counts (utils/trusted-proxy.ts) */
  isTrustedProxy: ProxyTrust
  /**
   * POST burst: max(10, 2 × submissionLimit) per client network and 60 s, at most 100 000 networks (a new one evicts the
   * one seen least recently, utils/failure-limiter.ts)
   */
  limiter: FailureLimiter
  /** GET and HEAD: 600 per client network and 60 s, at most 100 000 networks (likewise) */
  getLimiter: FailureLimiter
  /**
   * whether a socket peer runs platform code: a peer in the subnets of scantor-sandbox or scantor-scripts (DSC-5,
   * TrustedProxies.isUntrustedPeer of utils/trusted-proxy.ts)
   */
  isSandboxPeer: (peer: string | undefined) => boolean
  /** SCANTOR_OPT_OUT_SUBMISSION_LIMIT */
  submissionLimit: number
  /** SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS (the form's storage hint) */
  retentionDays: number
  loadState: () => Promise<DisclaimerState>
  submit: typeof submitOptOutRequest
  recordOutcome: (outcome: OptOutSubmissionOutcome) => void
  log: Logger
}

/** The status pages, rendered once: they hold no request data. */
const STATUS_BODIES = Object.fromEntries(Object.entries(STATUS_PAGES).map(([name, page]) => [name, renderStatusPage(page)])) as Record<
  keyof typeof STATUS_PAGES,
  string
>

interface Answer {
  status: number
  headers?: Record<string, string>
  body: string
}

/** The request target as an origin-form path, or null for absolute-form and other targets. */
function originFormPath(url: string | undefined): string | null {
  if (!url || !url.startsWith('/') || url.startsWith('//')) return null
  try {
    return new URL(url, 'http://disclaimer.invalid').pathname
  } catch {
    return null
  }
}

// eslint-disable-next-line no-control-regex -- control characters are exactly what the user agent loses
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g

/** Removes control characters, cuts at 512 characters; empty → null. */
export function sanitizeUserAgent(value: string | undefined): string | null {
  const cleaned = (value ?? '').replace(CONTROL_CHARACTERS, '').trim().slice(0, OPT_OUT_USER_AGENT_MAX_LENGTH)
  return cleaned === '' ? null : cleaned
}

/**
 * Discards the unread rest of a request body, so the connection stays usable while the answer is written; a body that
 * has not ended DISCARD_MS later gets its connection destroyed (utils/capped-body.ts explains why not at once).
 */
function discardBody(req: IncomingMessage): void {
  if (req.readableEnded) return
  const deadline = setTimeout(() => req.socket.destroy(), DISCARD_MS)
  deadline.unref()
  req.once('end', () => clearTimeout(deadline))
  req.resume()
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : value
}

export function createDisclaimerRequestHandler(options: DisclaimerListenerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const hostname = disclaimerHostname(options.disclaimerUrl)
  const https = new URL(options.disclaimerUrl).protocol === 'https:'
  const baseHeaders = disclaimerHeaders({ https, noStore: true })
  const { limiter, getLimiter, isSandboxPeer, log } = options

  function send(req: IncomingMessage, res: ServerResponse, answer: Answer): void {
    const headers = { ...baseHeaders, ...answer.headers, 'content-length': String(Buffer.byteLength(answer.body)) }
    res.writeHead(answer.status, headers)
    res.end(req.method === 'HEAD' ? undefined : answer.body)
  }

  function statusPage(status: number, page: keyof typeof STATUS_PAGES, headers?: Record<string, string>): Answer {
    return { status, headers, body: STATUS_BODIES[page] }
  }

  /** The published page with the form slot (the visitor's own page, re-rendered after a submission). */
  function page(state: DisclaimerState, status: number, clientIp: string, slot: FormSlot, headers?: Record<string, string>): Answer {
    const body = renderPreparedPage(cachedDisclaimerPage(state), {
      disclaimerUrl: options.disclaimerUrl,
      visitorIp: clientIp,
      formActive: state.formActive,
      slot,
      retentionDays: options.retentionDays,
    })
    return { status, headers, body }
  }

  /** R18: refuses cross-site requests of browsers; the page's own form passes (non-browser clients send no such headers). */
  function crossOrigin(req: IncomingMessage): boolean {
    const fetchSite = headerValue(req, 'sec-fetch-site')?.trim().toLowerCase()
    if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') return true
    const origin = headerValue(req, 'origin')?.trim()
    if (origin === undefined) return false
    if (origin === 'null') return fetchSite !== 'same-origin'
    try {
      return comparableHostname(new URL(origin).hostname) !== hostname
    } catch {
      return true
    }
  }

  async function submission(
    req: IncomingMessage,
    clientIp: string,
    clientNet: string,
    clientBlock: string,
  ): Promise<{ answer: Answer; outcome: OptOutSubmissionOutcome; optOutRequestId?: string } | null> {
    const state = await options.loadState()
    if (!state.published || !state.formActive) {
      discardBody(req)
      return { answer: statusPage(404, 'notFound'), outcome: 'inactive' }
    }
    // R19: the burst limiter comes before any other work, and every POST that gets here counts.
    if (limiter.isBlocked(clientNet)) {
      discardBody(req)
      return { answer: page(state, 429, clientIp, { kind: 'form', errors: [RATE_LIMITED] }, { 'retry-after': '60' }), outcome: 'rateLimited' }
    }
    limiter.recordFailure(clientNet)
    if (isSandboxPeer(req.socket.remoteAddress) || crossOrigin(req)) {
      discardBody(req)
      return { answer: page(state, 403, clientIp, { kind: 'form', errors: [REFUSED] }), outcome: 'refused' }
    }
    const contentType = (headerValue(req, 'content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (contentType !== FORM_CONTENT_TYPE) {
      discardBody(req)
      return { answer: page(state, 415, clientIp, { kind: 'form', errors: ['The form must be sent as a web form.'] }), outcome: 'invalid' }
    }
    const tooLarge = (): { answer: Answer; outcome: OptOutSubmissionOutcome } => ({
      answer: page(state, 413, clientIp, { kind: 'form', errors: ['The request is too large.'] }),
      outcome: 'invalid',
    })
    const declared = Number(headerValue(req, 'content-length') ?? '0')
    if (declared > FORM_BODY_LIMIT_BYTES) {
      discardBody(req)
      return tooLarge()
    }
    let body: Buffer
    try {
      body = await readCappedBody(req, FORM_BODY_LIMIT_BYTES)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'payloadTooLarge') return tooLarge()
      // The client closed the connection while sending: there is nobody to answer.
      return null
    }
    const form: ParsedOptOutForm = parseOptOutForm(body)
    if (form.errors.length > 0) {
      return { answer: page(state, 400, clientIp, { kind: 'form', values: form.values, errors: form.errors }), outcome: 'invalid' }
    }
    if (form.honeypot) return { answer: page(state, 200, clientIp, { kind: 'success', reference: randomUUID() }), outcome: 'honeypot' }
    const retryLater = (status: number, retryAfter: string, error: string) =>
      page(state, status, clientIp, { kind: 'form', values: form.values, errors: [error] }, { 'retry-after': retryAfter })
    try {
      const result = await options.submit(
        {
          targets: form.targets,
          name: form.name,
          email: form.email,
          message: form.message,
          clientIp,
          clientNet,
          clientBlock,
          userAgent: sanitizeUserAgent(headerValue(req, 'user-agent')),
        },
        { perNetPerHour: options.submissionLimit },
      )
      switch (result.kind) {
        case 'accepted':
          return {
            answer: page(state, 200, clientIp, { kind: 'success', reference: result.optOutRequestId }),
            outcome: 'accepted',
            optOutRequestId: result.optOutRequestId,
          }
        case 'rateLimited':
          return { answer: retryLater(429, '3600', RATE_LIMITED), outcome: 'rateLimited' }
        case 'pendingCap':
          return { answer: retryLater(503, '3600', UNAVAILABLE), outcome: 'unavailable' }
      }
    } catch (error) {
      log.error('storing an opt-out request failed', { err: error, clientNet })
      return { answer: retryLater(503, '60', UNAVAILABLE), outcome: 'unavailable' }
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, requestId: string): Promise<void> {
    if (hostnameOfHostHeader(req.headers.host) !== hostname) {
      discardBody(req)
      send(req, res, {
        status: 421,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: 'Misdirected Request: this listener serves only the disclaimer page.\n',
      })
      return
    }
    const path = originFormPath(req.url)
    if (path === null) {
      discardBody(req)
      send(req, res, statusPage(400, 'badRequest'))
      return
    }
    const method = req.method ?? 'GET'
    const clientIp = computeClientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], options.isTrustedProxy)
    const { net: clientNet, block: clientBlock } = clientNetworks(clientIp)
    const read = method === 'GET' || method === 'HEAD'
    if (read) {
      if (getLimiter.isBlocked(clientNet)) {
        send(req, res, statusPage(429, 'tooManyRequests', { 'retry-after': '60' }))
        log.debug('disclaimer request', { requestId, method, path, clientNet, status: 429 })
        return
      }
      getLimiter.recordFailure(clientNet)
    }

    let answer: Answer
    if (path === '/opt-out' && method === 'POST') {
      const result = await submission(req, clientIp, clientNet, clientBlock)
      if (result === null) {
        res.destroy()
        return
      }
      options.recordOutcome(result.outcome)
      send(req, res, result.answer)
      log.info('opt-out submission', {
        requestId,
        clientNet,
        outcome: result.outcome,
        status: result.answer.status,
        ...(result.optOutRequestId ? { optOutRequestId: result.optOutRequestId } : {}),
      })
      return
    }
    if (path === '/') {
      if (read) {
        const state = await options.loadState()
        answer = state.published ? page(state, 200, clientIp, { kind: 'form' }) : statusPage(404, 'notFound')
      } else {
        answer = statusPage(405, 'methodNotAllowed', { allow: 'GET, HEAD' })
      }
    } else if (path === '/opt-out') {
      answer = read ? { status: 303, headers: { location: '/#opt-out' }, body: '' } : statusPage(405, 'methodNotAllowed', { allow: 'GET, HEAD, POST' })
    } else {
      answer = statusPage(404, 'notFound')
    }
    discardBody(req)
    send(req, res, answer)
    log.debug('disclaimer request', { requestId, method, path, clientNet, status: answer.status })
  }

  return (req, res) => {
    const requestId = randomUUID()
    handle(req, res, requestId).catch((error: unknown) => {
      log.error('disclaimer listener request failed', { err: error, path: originFormPath(req.url) })
      if (res.headersSent) {
        res.destroy()
        return
      }
      discardBody(req)
      send(req, res, statusPage(503, 'unavailable', { 'retry-after': '60' }))
    })
  }
}

/**
 * The disclaimer listener's HTTP server: 30 s per request, 15 s for the headers. Started and stopped with
 * utils/http-listener.ts, like the editor listener.
 */
export function createDisclaimerServer(options: DisclaimerListenerOptions): Server {
  const server = createServer({ requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: HEADERS_TIMEOUT_MS })
  server.on('request', createDisclaimerRequestHandler(options))
  server.on('clientError', answerClientError('disclaimer listener', options.log))
  return server
}
