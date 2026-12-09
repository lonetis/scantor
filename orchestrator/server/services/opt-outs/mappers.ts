import type { OptOut, OptOutRequest, OptOutResolution, OptOutSummary, OptOutTargetPreview } from '#shared/types/opt-outs'
import type { OptOutRequestState } from '#shared/utils/enums'
import type { OptOutDoc, OptOutRequestDoc, OptOutResolutionDoc, OptOutTargetPreviewDoc } from '../../types/documents'
import { isoDate, isoDateOrNull } from '../../utils/serialize'

// Representations of the opt-out area (docs/api.md tag opt-outs). Internal fields stay internal: `emptySince` of a
// resolution and `shortIpv6Prefixes` of a preview (the cap check of an approval reads it) never leave the server; the
// announced prefixes of an AS number only with getOptOut. What a representation names of another document (the state of
// an opt-out's request, the opt-outs of a request) is looked up by the caller, once per page or document (index.ts).

const DAY_MS = 86_400_000

function toApiResolution(doc: OptOutResolutionDoc, withPrefixes: boolean): OptOutResolution {
  const resolution: OptOutResolution = {
    state: doc.state,
    at: isoDateOrNull(doc.at),
    addresses: doc.addresses,
    prefixCount: doc.prefixCount,
    changedAt: isoDateOrNull(doc.changedAt),
    ipv4Addresses: doc.ipv4Addresses,
    cname: doc.cname,
    error: doc.error,
    excluded: doc.excluded ?? null,
  }
  if (withPrefixes) resolution.prefixes = doc.prefixes ?? []
  return resolution
}

/**
 * `OptOut`; `requestState` is the state of the request optOutRequestId (null without one or when it no longer exists),
 * `prefixes` adds the announced prefixes of an AS number (getOptOut).
 */
export function toApiOptOut(doc: OptOutDoc, options: { requestState: OptOutRequestState | null; prefixes?: boolean }): OptOut {
  return {
    id: doc._id,
    kind: doc.kind,
    value: doc.value,
    blockAddresses: doc.blockAddresses,
    note: doc.note,
    optOutRequestId: doc.optOutRequestId,
    optOutRequestState: doc.optOutRequestId === null ? null : options.requestState,
    createdAt: isoDate(doc.createdAt),
    createdBy: doc.createdBy,
    updatedAt: isoDate(doc.updatedAt),
    updatedBy: doc.updatedBy,
    resolution: doc.resolution ? toApiResolution(doc.resolution, options.prefixes === true && doc.kind === 'asn') : null,
  }
}

function toApiPreview(doc: OptOutTargetPreviewDoc): OptOutTargetPreview {
  return {
    addresses: doc.addresses,
    prefixCount: doc.prefixCount,
    ipv4Addresses: doc.ipv4Addresses,
    cname: doc.cname,
    masterHost: doc.masterHost,
    error: doc.error,
    at: isoDate(doc.at),
  }
}

/** When a decided request expires (decidedAt + the retention); null while pending or when requests are kept forever. */
export function requestExpiresAt(decidedAt: Date | null, retentionDays: number): Date | null {
  return decidedAt && retentionDays > 0 ? new Date(decidedAt.getTime() + retentionDays * DAY_MS) : null
}

/**
 * `OptOutRequest`; `expiresAt` derives from SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS, `optOuts` are the opt-outs of
 * `optOutIds` that still exist (looked up by the caller), in the order of `optOutIds`.
 */
export function toApiOptOutRequest(doc: OptOutRequestDoc, retentionDays: number, optOuts: ReadonlyMap<string, OptOutSummary>): OptOutRequest {
  return {
    id: doc._id,
    state: doc.state,
    targets: doc.targets.map((target) => ({ kind: target.kind, value: target.value, preview: target.preview ? toApiPreview(target.preview) : null })),
    name: doc.name,
    email: doc.email,
    message: doc.message,
    clientIp: doc.clientIp,
    clientNet: doc.clientNet,
    clientBlock: doc.clientBlock,
    userAgent: doc.userAgent,
    createdAt: isoDate(doc.createdAt),
    updatedAt: isoDate(doc.updatedAt),
    decidedAt: isoDateOrNull(doc.decidedAt),
    decidedBy: doc.decidedBy,
    note: doc.note,
    optOutIds: doc.optOutIds,
    optOuts: doc.optOutIds.flatMap((id) => optOuts.get(id) ?? []),
    expiresAt: isoDateOrNull(requestExpiresAt(doc.decidedAt, retentionDays)),
  }
}
