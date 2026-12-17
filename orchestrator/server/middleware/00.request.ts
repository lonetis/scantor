import { randomUUID } from 'node:crypto'
import { defineEventHandler, getRequestHeader, setResponseHeader, setResponseStatus } from 'h3'
import { isDisclaimerHostHeader } from '../services/disclaimer/headers'
import type { ExportLinkContext } from '../services/exports/link-route'
import { CLIENT_IP_HEADER, computeClientIp, normalizeHost } from '../utils/client-ip'
import { useConfig } from '../utils/config'
import { useLogger } from '../utils/logger'
import type { Principal } from '../utils/principal'
import { proxyTrust } from '../utils/trusted-proxy'
import { classifyRequest, isTunnelHost } from '../utils/tunnel'

// First middleware (docs/auth.md §1, §4.3): request id, client IP header, 421 Misdirected Request on the dashboard
// listener for the editor host, for the disclaimer host name (any port, from every peer: a proxy or tunnel route that
// sends it here never serves the dashboard, /api or /mcp there; security.md DSC-1) and for a mismatched tunnel request
// (the tunnel URL's host from another peer, cloudflared with another host, or, without a tunnel URL, any request from
// the tunnel side, TUN-9; utils/tunnel.ts), and the access log line of every API, MCP, discovery and export link (`/dl`)
// request. An export link's line carries the export and the link's user once its token verified
// (services/exports/link-route.ts), and its path with the token redacted by the logger; a download sends one request
// per file, so the lines of successful (and rate-limited) /dl requests are debug.

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/
const log = useLogger('http')

// A refused tunnel mismatch is logged at most once per kind in this interval: a misrouted tunnel repeats it per request.
const MISMATCH_LOG_INTERVAL_MS = 60_000
const lastMismatchLog = new Map<string, number>()

/** True when the Host header names the editor origin (compared with the editor URL's default port removed). */
function isEditorHost(host: string | undefined): boolean {
  if (!host) return false
  try {
    const url = new URL(useConfig().editorUrl)
    const protocol = url.protocol as 'http:' | 'https:'
    return normalizeHost(host, protocol) === normalizeHost(url.host, protocol)
  } catch {
    return false
  }
}

/** The level of a request's access log line, or null for a request without one (pages). */
function accessLogLevel(path: string, status: number): 'info' | 'debug' | null {
  if (path === '/dl' || path.startsWith('/dl/')) return status < 400 || status === 429 ? 'debug' : 'info'
  return path.startsWith('/api/') || path === '/mcp' || path.startsWith('/.well-known/') ? 'info' : null
}

/**
 * Warns about a tunnel mismatch, at most once a minute per kind, so operators can diagnose a misrouted tunnel (a Host
 * override in its route, an unresolved cloudflared): the 421 returns before the access log line is registered.
 */
function logMismatch(host: string | undefined, peer: string | undefined, path: string, requestId: string): void {
  const { tunnelUrl } = useConfig()
  const kind =
    tunnelUrl === null
      ? 'tunnel request without a tunnel URL'
      : isTunnelHost(host, tunnelUrl)
        ? 'tunnel host from another peer'
        : 'another host from cloudflared'
  const now = Date.now()
  if (now - (lastMismatchLog.get(kind) ?? Number.NEGATIVE_INFINITY) < MISMATCH_LOG_INTERVAL_MS) return
  lastMismatchLog.set(kind, now)
  const message =
    tunnelUrl === null
      ? 'misdirected tunnel request refused with 421: without SCANTOR_TUNNEL_URL the tunnel serves only the disclaimer page, whose route must target http://orchestrator:3002'
      : 'misdirected tunnel request refused with 421: the tunnel route must target http://orchestrator:3000 with the host of the tunnel URL'
  log.warn(message, { kind, host: host?.slice(0, 256), peer, path: path.slice(0, 256), requestId })
}

export default defineEventHandler((event) => {
  const started = performance.now()
  const incoming = getRequestHeader(event, 'x-request-id')
  const requestId = incoming && REQUEST_ID.test(incoming) ? incoming : randomUUID()
  event.context.requestId = requestId
  setResponseHeader(event, 'X-Request-Id', requestId)

  // Clients can never inject the client IP header: it is replaced on every request.
  const headers = event.node.req.headers
  const clientIp = computeClientIp(event.node.req.socket.remoteAddress, headers['x-forwarded-for'], proxyTrust())
  headers[CLIENT_IP_HEADER] = clientIp
  event.context.clientIp = clientIp

  if (isEditorHost(getRequestHeader(event, 'host'))) {
    setResponseStatus(event, 421, 'Misdirected Request')
    setResponseHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
    return 'Misdirected Request: the editor origin is served by its own listener.\n'
  }

  if (isDisclaimerHostHeader(getRequestHeader(event, 'host'), useConfig().disclaimerUrl)) {
    setResponseStatus(event, 421, 'Misdirected Request')
    setResponseHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
    return 'Misdirected Request: the disclaimer page is served by its own listener.\n'
  }

  const path = event.path.split('?')[0] ?? '/'
  const origin = classifyRequest(event)
  if (origin === 'mismatch') {
    logMismatch(getRequestHeader(event, 'host'), event.node.req.socket.remoteAddress, path, requestId)
    setResponseStatus(event, 421, 'Misdirected Request')
    setResponseHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
    return useConfig().tunnelUrl === null
      ? 'Misdirected Request: without a tunnel URL the Cloudflare Tunnel serves only the disclaimer page.\n'
      : 'Misdirected Request: the tunnel URL is served only through the Cloudflare Tunnel, which serves nothing else.\n'
  }

  // The level depends on the status, known only once the response finished; pages get no line.
  event.node.res.once('finish', () => {
    const status = event.node.res.statusCode
    const level = accessLogLevel(path, status)
    if (level === null) return
    const principal = event.context.principal as Principal | null | undefined
    const exportLink = event.context.exportLink as ExportLinkContext | undefined
    log[level]('request', {
      requestId,
      method: event.method,
      path,
      origin,
      status,
      durationMs: Math.round(performance.now() - started),
      clientIp,
      principal: principal?.kind,
      userId: principal?.kind === 'user' ? principal.user.id : principal?.kind === 'scriptRun' ? principal.scriptRun.userId : undefined,
      operationId: (event.context.operation as { operationId?: string } | undefined)?.operationId,
      code: typeof event.context.errorCode === 'string' ? event.context.errorCode : undefined,
      exportId: exportLink?.exportId,
      linkUserId: exportLink?.userId,
    })
  })
})
