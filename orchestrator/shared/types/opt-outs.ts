import type {
  NodeState,
  OptOutBlocklistError,
  OptOutEnforcementMode,
  OptOutExclusionCode,
  OptOutImportOutcome,
  OptOutRequestState,
  OptOutResolutionError,
  OptOutResolutionState,
  OptOutTargetKind,
} from '../utils/enums'
import type { IsoDate, JobRef } from './common'
import type { NodeOptOutReport } from './nodes'

// Opt-out representations (docs/api.md, tag opt-outs): opt-out requests, opt-outs, checks and the blocklist.

export interface OptOutTargetPreview {
  /** domain: resolved addresses (≤ 64); else null */
  addresses: string[] | null
  /** asn: announced prefixes after filtering; else null */
  prefixCount: number | null
  /** ip, IPv4 cidr, domain and asn: IPv4 addresses covered; IPv6 ip/cidr: null (shown as "IPv6 range") */
  ipv4Addresses: number | null
  /** domain: the CNAME chain when it leaves the opted-out domain; else null */
  cname: string[] | null
  /** a master host the target (or its preview addresses) covers (admins only); else null */
  masterHost: string | null
  error: OptOutResolutionError | null
  at: IsoDate
}

export interface OptOutRequestTarget {
  kind: OptOutTargetKind
  value: string
  preview: OptOutTargetPreview | null
}

export interface OptOutRequest {
  id: string
  state: OptOutRequestState
  targets: OptOutRequestTarget[]
  name: string | null
  email: string | null
  message: string | null
  clientIp: string
  /** the client network (IPv4 /32, IPv6 /64) and block (IPv4 /24, IPv6 /48) the submission limits key on */
  clientNet: string
  clientBlock: string
  userAgent: string | null
  createdAt: IsoDate
  updatedAt: IsoDate
  decidedAt: IsoDate | null
  decidedBy: string | null
  note: string | null
  optOutIds: string[]
  /** the opt-outs of optOutIds that still exist, in that order (an id whose opt-out was deleted since is left out) */
  optOuts: OptOutSummary[]
  /** derived: decidedAt + SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS; null while pending or with retention 0 */
  expiresAt: IsoDate | null
}

/** An opt-out an approved request created or matched, as its request names it. */
export interface OptOutSummary {
  id: string
  kind: OptOutTargetKind
  value: string
}

export interface OptOutResolution {
  state: OptOutResolutionState
  at: IsoDate | null
  /** domain: resolved addresses (≤ 64); else null */
  addresses: string[] | null
  /** asn: number of announced prefixes; else null */
  prefixCount: number | null
  /** asn, getOptOut only: every announced prefix */
  prefixes?: string[]
  /** domain and asn: the last time a refresh changed the kept addresses or prefixes; null until then */
  changedAt: IsoDate | null
  /** domain: the number of resolved IPv4 addresses (whatever blockAddresses); asn: IPv4 addresses its prefixes cover */
  ipv4Addresses: number | null
  /** domain: the CNAME chain when it leaves the opted-out domain; else null */
  cname: string[] | null
  /** why the last resolution failed (it keeps the addresses or prefixes of the last success); else null */
  error: OptOutResolutionError | null
  /** why the last compile left the entry out of the blocklist (a cap); null while it is compiled */
  excluded: OptOutExclusionCode | null
}

export interface OptOut {
  id: string
  kind: OptOutTargetKind
  value: string
  /** domains: also block the resolved addresses (else DNS refusal only); always true for other kinds */
  blockAddresses: boolean
  note: string | null
  optOutRequestId: string | null
  /** the state of the request optOutRequestId; null without one or when it was deleted since */
  optOutRequestState: OptOutRequestState | null
  createdAt: IsoDate
  createdBy: string | null
  updatedAt: IsoDate
  updatedBy: string | null
  /** null for ip and cidr */
  resolution: OptOutResolution | null
}

export type OptOutMatchVia = 'address' | 'prefix' | 'domainAddress' | 'asnPrefix' | 'domain' | 'asn'

export interface OptOutCheckMatch {
  optOutId: string
  kind: OptOutTargetKind
  value: string
  via: OptOutMatchVia
}

export interface OptOutCheck {
  target: { kind: OptOutTargetKind; value: string }
  /** ip: in the blocklist; cidr: wholly in it; domain: refused by DNS; asn: an asn opt-out with this value exists */
  covered: boolean
  matches: OptOutCheckMatch[]
  blocklistRevision: number
}

export interface OptOutBlocklistNode {
  id: string
  name: string
  builtIn: boolean
  state: NodeState
  /** the node enforces the required revision, whatever the enforcement mode (true while nothing is required) */
  enforcing: boolean
  /** the node reports the newest revision (`optOut.revision === revision`) */
  current: boolean
  /** null without a report: the daemon has not learnt the list since it started, or it is of a previous minor version (upgrade it) */
  optOut: NodeOptOutReport | null
  /** info.resolver.stats.optOutDomains; null without a resolver report */
  dnsDomains: number | null
}

export interface OptOutBlocklist {
  revision: number
  requiredRevision: number | null
  sha256: string
  enforcement: OptOutEnforcementMode
  /** strict and requiredRevision ≠ null: placement and test runs wait for enforcing nodes */
  gating: boolean
  /** no prefixes and no domains: nodes remove their table */
  empty: boolean
  /**
   * excluded: domain and asn opt-outs the compile left out because of a cap (their resolution.excluded is
   * tooManyPrefixes or tooManyAddresses)
   */
  counts: { optOuts: number; v4: number; v6: number; domains: number; ipv4Addresses: number; excluded: number }
  /** the number of pending opt-out requests (one count; the dashboard's badge polls it instead of listing requests) */
  pendingRequests: number
  compiledAt: IsoDate | null
  refreshedAt: IsoDate | null
  error: { code: OptOutBlocklistError; message: string; at: IsoDate } | null
  /** the active optOutRefresh job, if any */
  refresh: JobRef | null
  nodes: OptOutBlocklistNode[]
  /** only with ?prefixes=true */
  prefixes?: { v4: string[]; v6: string[]; domains: string[] }
}

/** One opt-out of an export file: what an import needs, without ids, request links, admins or resolutions. */
export interface OptOutExportEntry {
  kind: OptOutTargetKind
  value: string
  blockAddresses: boolean
  note: string | null
  createdAt: IsoDate
  updatedAt: IsoDate
}

/** The JSON export of the opt-out list (exportOptOuts): importOptOuts takes its `optOuts` as they are. */
export interface OptOutExportFile {
  format: 'scantor-opt-outs'
  version: 1
  exportedAt: IsoDate
  count: number
  /** sorted by kind and value */
  optOuts: OptOutExportEntry[]
}

/** What an import did to one target: inserted it, upgraded the opt-out (address blocking, its note) or nothing. */
export interface OptOutImportItem {
  id: string
  kind: OptOutTargetKind
  value: string
  outcome: OptOutImportOutcome
}

/** The response of importOptOuts: the outcome counts and one item per target in file order (duplicates merged). */
export interface OptOutImportResult {
  created: number
  updated: number
  unchanged: number
  items: OptOutImportItem[]
}
