import { type H3Event, send, setResponseHeader, setResponseHeaders, setResponseStatus } from 'h3'
import { EXPORT_OBJECT_PATH, EXPORT_OBJECT_SEAL, parseExportFilePath } from '#shared/utils/export-paths'
import { clientNetworks } from '#shared/utils/ip'
import { isBootComplete } from '../../utils/boot'
import { apiError } from '../../utils/errors'
import { parseExportLinkToken, verifyFileSeal } from '../../utils/export-links'
import { FailureLimiter } from '../../utils/failure-limiter'
import { useLogger } from '../../utils/logger'
import { rawPathOf } from '../../utils/request-path'
import { contentDisposition, DOWNLOAD_URL_TTL_SECONDS, presignFast } from '../../utils/s3'
import { type LinkDecision, linkAccess } from './link-access'

// `/dl`, the route of export links (docs/api.md §9, security.md DL-8..DL-13):
//
//   /dl/<exportId>/sdl_<token48>/o/<object path>                          an object of the parquet export itself
//   /dl/<exportId>/sdl_<token48>/<seal44>/files/<seq>/<fileId>/<safeName>  one listed file of its scan
//
// Outside /api: no principal, no operation, no OpenAPI entry; the link token is the credential. Every MAC (token, file
// seal) is verified before any database read, so a forged or malformed link costs no read and answers 404; a link whose
// MACs verify but whose export is gone, expired, revoked or no longer readable by its user answers 410 exportGone (only
// holders of a once-valid link can see the difference). Then the request-time access decision (link-access.ts) and an
// empty-body 302 to a fresh 10-minute presigned GET or HEAD on SCANTOR_S3_PUBLIC_URL: the bytes go from S3 to the
// client. The S3 key comes only from MAC-verified parts of the path and the export document, never from other request
// text.
// 404 and 410 count as failures of the client network; past the limit the network gets cheap 429s.

/** The message of every 404: the path, which holds the secret token, is never echoed. */
export const EXPORT_LINK_NOT_FOUND_MESSAGE = 'no download at this link'
export const EXPORT_LINK_GONE_MESSAGE = 'This download link no longer works. Get a current one with getExportLinks (web UI: Download links).'

const LINK_PATH = /^\/dl\/([0-9a-f-]{36})\/(sdl_[A-Za-z0-9_-]{48})\/(o|[A-Za-z0-9_-]{44})\/(.+)$/
const MINUTE_MS = 60_000
/** Failed requests (404, 410) per client network and minute before 429. */
const FAILURE_LIMIT = 60
const LIMITER_MAX_KEYS = 10_000

/** The failures of each client network (IPv4 /32, IPv6 /64); swept lazily, at most once a minute. */
export const linkFailures = new FailureLimiter(FAILURE_LIMIT, MINUTE_MS, LIMITER_MAX_KEYS)
let lastSweep = 0
// A blocked network is warned about at most once a minute.
const lastBlockedWarning = new Map<string, number>()

const log = useLogger('exports')

/** What 00.request's access log line carries of a link whose token verified (never the token). */
export interface ExportLinkContext {
  exportId: string
  userId: string
}

function sweep(now: number): void {
  if (now - lastSweep < MINUTE_MS) return
  lastSweep = now
  linkFailures.sweep(now)
  for (const [net, at] of lastBlockedWarning) if (now - at >= MINUTE_MS) lastBlockedWarning.delete(net)
}

function warnBlocked(net: string, now: number): void {
  if (now - (lastBlockedWarning.get(net) ?? Number.NEGATIVE_INFINITY) < MINUTE_MS) return
  if (lastBlockedWarning.size >= LIMITER_MAX_KEYS) lastBlockedWarning.clear()
  lastBlockedWarning.set(net, now)
  log.warn('export link requests refused with 429: too many failed requests from this network', { net })
}

function notFound(net: string): never {
  linkFailures.recordFailure(net)
  throw apiError('notFound', EXPORT_LINK_NOT_FOUND_MESSAGE)
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** The handler of `routes/dl/[...path].ts` (every method). */
export async function handleExportLinkRequest(event: H3Event): Promise<void> {
  setResponseHeaders(event, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' })
  if (!isBootComplete()) {
    setResponseHeader(event, 'Retry-After', 5)
    throw apiError('unavailable', 'the orchestrator is starting')
  }

  const now = Date.now()
  sweep(now)
  const net = clientNetworks(String(event.context.clientIp ?? '')).net
  if (linkFailures.isBlocked(net, now)) {
    warnBlocked(net, now)
    setResponseHeader(event, 'Retry-After', 60)
    throw apiError('tooManyRequests', 'too many failed download requests from your network; try again in a minute')
  }

  const method = event.method
  if (method !== 'GET' && method !== 'HEAD') {
    setResponseHeader(event, 'Allow', 'GET, HEAD')
    throw apiError('methodNotAllowed', `${method} is not allowed here`, { allowed: ['GET', 'HEAD'] })
  }

  // The raw request target without its query (h3 decodes event.path): only the canonical spelling of a link matches.
  const match = LINK_PATH.exec(rawPathOf((event.node.req as { originalUrl?: string }).originalUrl || event.node.req.url))
  if (!match) notFound(net)
  const exportId = match[1]!
  const token = match[2]!
  const seal = match[3]!
  const path = match[4]!
  const link = parseExportLinkToken(exportId, token)
  if (!link) notFound(net)
  event.context.exportLink = { exportId, userId: link.userId } satisfies ExportLinkContext

  let file: { seq: number; executionId: string; fileId: string; safeName: string } | null = null
  if (seal === EXPORT_OBJECT_SEAL) {
    if (!EXPORT_OBJECT_PATH.test(path)) notFound(net)
  } else {
    const parsed = parseExportFilePath(path)
    const verified = parsed && verifyFileSeal(exportId, seal, parsed.seq, parsed.fileId, parsed.safeName)
    if (!parsed || !verified) notFound(net)
    file = { ...parsed, executionId: verified.executionId }
  }

  // Every MAC verified: the first database read.
  let decision: LinkDecision
  try {
    decision = await linkAccess.resolve({ exportId, ...link })
  } catch (error) {
    log.warn('export link access check failed', { exportId, linkUserId: link.userId, err: error })
    throw apiError('unavailable', 'the download cannot be checked right now; try again')
  }
  if (!decision.ok || decision.expiresAt.getTime() <= Date.now()) {
    linkFailures.recordFailure(net)
    throw apiError('exportGone', EXPORT_LINK_GONE_MESSAGE)
  }

  const key = file ? `files/${decision.scanId}/${file.seq}/${file.executionId}/${file.fileId}/${file.safeName}` : `${decision.key}${path}`
  const { url } =
    method === 'HEAD'
      ? presignFast({ key, method: 'HEAD', profile: 'public', ttlSeconds: DOWNLOAD_URL_TTL_SECONDS })
      : presignFast({
          key,
          method: 'GET',
          profile: 'public',
          ttlSeconds: DOWNLOAD_URL_TTL_SECONDS,
          responseContentType: 'application/octet-stream',
          responseContentDisposition: contentDisposition('attachment', basename(path)),
        })
  // Not h3's sendRedirect, which writes an HTML body: an empty body without a content type.
  setResponseStatus(event, 302)
  setResponseHeaders(event, { Location: url, 'Content-Length': 0 })
  return send(event, '')
}
