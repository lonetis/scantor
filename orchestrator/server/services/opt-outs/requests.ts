import { randomUUID } from 'node:crypto'
import type { OptOutTarget } from '#shared/utils/opt-out-targets'
import type { OptOutRequestDoc } from '../../types/documents'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { NODE_EVENT_SPACE, recordEvents } from '../nodes/events'
import { BLOCKLIST_ID, ensureBlocklist } from './blocklist'
import { createPreviewJob } from './index'

// Submissions of the opt-out form (docs/api.md tag opt-outs; the disclaimer listener calls submitOptOutRequest after it
// validated the form): per-network and per-block hourly limits, a cap on pending requests, the request stored without
// previews, the `optOut.requested` event at most once per 15 minutes (counts only, never what the submitter wrote) and
// the `optOutPreview` job. Never the refresh job: anonymous input must not delay the compile of approved opt-outs.
//
// The limits hold across concurrent submissions and orchestrator processes without a lock: a submission counts before
// its insert (the cheap refusal) and again after it, now including itself and every concurrent one, and withdraws its own
// request when it went beyond a limit. Racing submissions may all withdraw (fail closed), never all stay.

/** Pending requests beyond which the form accepts nothing (admins delete a flood with deleteOptOutRequests). */
export const OPT_OUT_PENDING_MAX = 1000
/** `optOut.requested` is recorded at most once per this interval. */
export const OPT_OUT_REQUEST_EVENT_INTERVAL_MS = 15 * 60_000
const HOUR_MS = 3_600_000
/** A client block (IPv4 /24, IPv6 /48) may submit this many times the limit of one client network. */
const BLOCK_FACTOR = 4

const log = useLogger('opt-outs')

export interface NewOptOutRequestInput {
  targets: OptOutTarget[]
  name: string | null
  email: string | null
  message: string | null
  clientIp: string
  /** the client network (IPv4 /32, IPv6 /64) and block (IPv4 /24, IPv6 /48) of clientIp (clientNetworks) */
  clientNet: string
  clientBlock: string
  userAgent: string | null
}

export type SubmitOptOutOutcome = { kind: 'accepted'; optOutRequestId: string } | { kind: 'rateLimited' } | { kind: 'pendingCap' }

function requestedMessage(pending: number): string {
  return pending === 1 ? '1 opt-out request waits for review' : `${pending} opt-out requests wait for review`
}

/**
 * Records `optOut.requested` unless it was recorded within the last 15 minutes (a conditional update of
 * `lastRequestEventAt` on the blocklist document decides, across every orchestrator process).
 */
async function recordRequestedEvent(now: Date): Promise<void> {
  const { blocklistMeta, optOutRequests } = useCollections()
  await ensureBlocklist(now)
  const due = new Date(now.getTime() - OPT_OUT_REQUEST_EVENT_INTERVAL_MS)
  const claimed = await blocklistMeta.updateOne(
    { _id: BLOCKLIST_ID, $or: [{ lastRequestEventAt: null }, { lastRequestEventAt: { $lte: due } }] },
    { $set: { lastRequestEventAt: now } },
  )
  if (claimed.matchedCount === 0) return
  const pending = await optOutRequests.countDocuments({ state: 'pending' })
  await recordEvents([
    {
      ...NODE_EVENT_SPACE,
      userId: null,
      type: 'optOut.requested',
      level: 'info',
      message: requestedMessage(pending),
      data: { pending },
      at: now,
    },
  ])
}

/** The refusal the limits of a submission call for, or null; `own` is 1 once its request is stored (the counts include it). */
async function limitRefusal(
  input: Pick<NewOptOutRequestInput, 'clientNet' | 'clientBlock'>,
  perNetPerHour: number,
  now: Date,
  own: 0 | 1,
): Promise<{ kind: 'rateLimited' } | { kind: 'pendingCap' } | null> {
  const { optOutRequests } = useCollections()
  const since = new Date(now.getTime() - HOUR_MS)
  const [perNet, perBlock, pending] = await Promise.all([
    optOutRequests.countDocuments({ clientNet: input.clientNet, createdAt: { $gte: since } }),
    optOutRequests.countDocuments({ clientBlock: input.clientBlock, createdAt: { $gte: since } }),
    optOutRequests.countDocuments({ state: 'pending' }),
  ])
  if (perNet - own >= perNetPerHour || perBlock - own >= BLOCK_FACTOR * perNetPerHour) return { kind: 'rateLimited' }
  if (pending - own >= OPT_OUT_PENDING_MAX) return { kind: 'pendingCap' }
  return null
}

/**
 * Stores a validated submission of the opt-out form: `rateLimited` when the client network reached `perNetPerHour`
 * requests within the last hour or its block four times as many, `pendingCap` at OPT_OUT_PENDING_MAX pending requests,
 * checked before the insert and again after it (the request is withdrawn when concurrent submissions took the room).
 * MongoDB errors of the checks and the insert reach the caller (the listener answers 503); the event and the preview
 * job after the insert never fail an accepted request (the refresh loop creates the job anyway).
 */
export async function submitOptOutRequest(input: NewOptOutRequestInput, options: { perNetPerHour: number; now?: Date }): Promise<SubmitOptOutOutcome> {
  const { optOutRequests } = useCollections()
  const now = options.now ?? new Date()
  const early = await limitRefusal(input, options.perNetPerHour, now, 0)
  if (early) return early

  const doc: OptOutRequestDoc = {
    _id: randomUUID(),
    state: 'pending',
    targets: input.targets.map((target) => ({ kind: target.kind, value: target.value })),
    name: input.name,
    email: input.email,
    message: input.message,
    clientIp: input.clientIp,
    clientNet: input.clientNet,
    clientBlock: input.clientBlock,
    userAgent: input.userAgent,
    createdAt: now,
    updatedAt: now,
    decidedAt: null,
    decidedBy: null,
    note: null,
    optOutIds: [],
  }
  await optOutRequests.insertOne(doc)
  // The counts now include this request and every concurrent one that was inserted before them.
  const late = await limitRefusal(input, options.perNetPerHour, now, 1)
  if (late) {
    await optOutRequests.deleteOne({ _id: doc._id })
    log.info('an opt-out submission was withdrawn after concurrent submissions reached a limit', { outcome: late.kind, clientBlock: input.clientBlock })
    return late
  }

  try {
    await recordRequestedEvent(now)
  } catch (error) {
    log.warn('recording optOut.requested failed', { optOutRequestId: doc._id, err: error })
  }
  try {
    await createPreviewJob()
  } catch (error) {
    log.warn('creating the opt-out preview job failed; the refresh loop creates it', { optOutRequestId: doc._id, err: error })
  }
  return { kind: 'accepted', optOutRequestId: doc._id }
}
