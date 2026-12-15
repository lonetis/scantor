import { OPT_OUT_EXPORT_FILE_FORMAT, OPT_OUT_EXPORT_FILE_VERSION, OPT_OUT_NOTE_MAX_LENGTH } from '#shared/schemas/opt-outs'
import type { Disclaimer } from '#shared/types/disclaimer'
import type { NodeOptOutReport, NodeResolverStats } from '#shared/types/nodes'
import type { OptOut, OptOutRequest, OptOutRequestTarget, OptOutSummary, OptOutTargetPreview } from '#shared/types/opt-outs'
import { OPT_OUT_TARGET_KINDS, type OptOutExclusionCode, type OptOutRequestState, type OptOutTargetKind } from '#shared/utils/enums'
import { ipv4AddressCount } from '#shared/utils/ip'
import {
  OPT_OUT_CONFIRM_IPV4_ADDRESSES,
  OPT_OUT_IMPORT_MAX_ENTRIES,
  type OptOutCoverage,
  type OptOutCoverageItem,
  type OptOutTarget,
  optOutCoverageOf,
  parseOptOutTarget,
  parseOptOutTargetLines,
  targetRange,
} from '#shared/utils/opt-out-targets'
import { stripEscapes } from './ansi'
import { formatCount, plural } from './format'

// Opt-outs and the disclaimer page in the UI (docs/ui.md §5.26, §5.27): kind labels, what an opt-out covers (the CLI's
// COVERS column), the preview line of a requested target, the warnings of a broad selection (the 422
// confirmationRequired thresholds of docs/api.md §4.25, counted by shared/utils/opt-out-targets.ts like the server),
// the choices and the body of an approval, the input, the preview and the body of an import of the list, the links
// between requests and opt-outs, the readable texts of the error and exclusion codes of resolutions and node reports,
// the opt-out part of a node page, and why the disclaimer page or its opt-out form is not live. Pure functions; the
// data lives in composables/useOptOuts.ts and composables/useDisclaimer.ts.

export const OPT_OUT_KIND_LABELS: Readonly<Record<OptOutTargetKind, string>> = {
  ip: 'IP address',
  cidr: 'CIDR range',
  domain: 'Domain',
  asn: 'AS number',
}

/** The label of a target kind; an unknown kind (a newer server) as its text. */
export function optOutKindLabel(kind: string): string {
  return Object.hasOwn(OPT_OUT_KIND_LABELS, kind) ? OPT_OUT_KIND_LABELS[kind as OptOutTargetKind] : stripEscapes(kind)
}

/** The value of the state filter of the requests tab that lists every state. */
export const OPT_OUT_STATE_ANY = 'any'
export const OPT_OUT_REQUEST_STATE_ITEMS: readonly { label: string; value: OptOutRequestState | typeof OPT_OUT_STATE_ANY }[] = [
  { label: 'Pending', value: 'pending' },
  { label: 'Approved', value: 'approved' },
  { label: 'Rejected', value: 'rejected' },
  { label: 'Any', value: OPT_OUT_STATE_ANY },
]

/** The value of the kind filter of the opt-out list tab that lists every kind. */
export const OPT_OUT_KIND_ANY = 'any'
export const OPT_OUT_KIND_ITEMS: readonly { label: string; value: OptOutTargetKind | typeof OPT_OUT_KIND_ANY }[] = [
  { label: 'Any', value: OPT_OUT_KIND_ANY },
  ...(Object.entries(OPT_OUT_KIND_LABELS) as [OptOutTargetKind, string][]).map(([value, label]) => ({ label, value })),
]

const DASH = '–'

/** "1 address", "256 addresses" or "IPv6 address" / "IPv6 range" for an ip or cidr value. */
function rangeText(kind: OptOutTargetKind, value: string): string {
  const range = targetRange({ kind, value })
  if (!range) return DASH
  if (range.bytes.length === 16) return kind === 'ip' ? 'IPv6 address' : 'IPv6 range'
  return plural(ipv4AddressCount(range.bits), 'address', 'addresses')
}

/**
 * What an opt-out covers, as the CLI's COVERS column: an ip "1 address" ("IPv6 address"), a cidr "<n> addresses"
 * ("IPv6 range"), a domain "<n> addresses" or "DNS only" without address blocking, an AS number "<n> prefixes"; "–"
 * before the first resolution.
 */
export function coversText(optOut: Pick<OptOut, 'kind' | 'value' | 'blockAddresses' | 'resolution'>): string {
  switch (optOut.kind) {
    case 'ip':
    case 'cidr':
      return rangeText(optOut.kind, optOut.value)
    case 'domain': {
      if (!optOut.blockAddresses) return 'DNS only'
      const addresses = optOut.resolution?.addresses
      return addresses ? plural(addresses.length, 'address', 'addresses') : DASH
    }
    case 'asn': {
      const count = optOut.resolution?.prefixCount
      return count === null || count === undefined ? DASH : plural(count, 'prefix', 'prefixes')
    }
    default:
      return DASH
  }
}

const RESOLUTION_ERROR_TEXT: Record<string, string> = {
  dnsFailed: 'the DNS lookup failed',
  dnsTimeout: 'the DNS lookup timed out',
  asnUnreachable: 'RIPEstat is unreachable',
  asnTimeout: 'RIPEstat did not answer in time',
  asnHttpError: 'RIPEstat answered with an error',
  asnRateLimited: 'RIPEstat limited the requests',
  asnInvalidResponse: 'RIPEstat sent an invalid answer',
  asnTooManyPrefixes: 'RIPEstat announced more prefixes than an AS number may have',
  budgetExhausted: 'not looked up yet (the next preview run continues)',
}

/** The readable text of a resolution or preview error code (a fixed vocabulary; an unknown code as its text). */
export function resolutionErrorText(code: string | null | undefined): string | null {
  if (!code) return null
  return RESOLUTION_ERROR_TEXT[code] ?? stripEscapes(code)
}

const NODE_OPT_OUT_ERROR_TEXT: Record<string, string> = {
  noNft: 'nft is missing in the daemon image',
  nftFailed: 'nft refused the opt-out table; see the daemon log',
  bridgeNotFound: 'The helper sees no worker bridge (rootless Docker?)',
  noBridge: 'The worker network has no bridge yet',
  invalidInput: "The list failed the helper's validation",
  helperFailed: 'The network policy helper could not run',
  skipped: 'The daemon could not start the network policy helper',
  fetchFailed: 'A newer list could not be fetched; the previous one is enforced',
  tooLarge: 'A newer list is too large for the daemon; the previous one is enforced',
}

/** The readable text of an `info.optOut.error` code of a node report (an unknown code as its text). */
export function nodeOptOutErrorText(code: string | null | undefined): string | null {
  if (!code) return null
  return NODE_OPT_OUT_ERROR_TEXT[code] ?? stripEscapes(code)
}

/** The nodes table warning of a node's opt-out report: a table that is not applied, or a stale list; else null. */
export function nodeOptOutWarning(report: { state: string; error: string | null } | null | undefined): string | null {
  if (!report) return null
  const error = nodeOptOutErrorText(report.error)
  if (report.state === 'failed') return error ? `Opt-out list not applied (${error})` : 'Opt-out list not applied'
  if (report.state === 'applied' && error) return `Opt-out list stale (${error})`
  return null
}

const EXCLUSION_TEXT: Readonly<Record<OptOutExclusionCode, string>> = {
  tooManyPrefixes: 'excluded by a cap: the blocklist would hold too many prefixes',
  tooManyAddresses: 'excluded by a cap: the blocklist would cover too many addresses',
}

/**
 * Why the last compile left a domain or AS number out of the blocklist (`resolution.excluded`), or null while it is
 * compiled; an unknown code (a newer server) still reads "excluded by a cap".
 */
export function exclusionText(code: string | null | undefined): string | null {
  if (!code) return null
  return Object.hasOwn(EXCLUSION_TEXT, code) ? EXCLUSION_TEXT[code as OptOutExclusionCode] : `excluded by a cap (${stripEscapes(code)})`
}

/**
 * What a node without an opt-out report is told. A current daemon sends none from its start until it has learnt the
 * list (R29), and a daemon older than opt-out enforcement never sends one.
 */
export const NODE_OPT_OUT_MISSING_TEXT =
  'Opt-out enforcement not reported yet: the daemon has not learnt the list since it started, or it is older than opt-out enforcement and needs an upgrade'

/** The last name of a CNAME chain: the host the opted-out domain is an alias of. */
export function cnameTarget(preview: Pick<OptOutTargetPreview, 'cname'> | null | undefined): string | null {
  const chain = preview?.cname
  return chain && chain.length > 0 ? stripEscapes(chain.at(-1)!) : null
}

/** "covers master host <host>" for a preview that covers a host of this master, else null. */
export function masterHostText(preview: Pick<OptOutTargetPreview, 'masterHost'> | null | undefined): string | null {
  return preview?.masterHost ? `covers master host ${stripEscapes(preview.masterHost)}` : null
}

/**
 * The preview line of a requested target: the resolved addresses of a domain, "<n> prefixes · <n> IPv4 addresses" of
 * an AS number, "<n> addresses" or "IPv6 range" of a range, and "failed: <error>". Ranges need no lookup, so they read
 * the same before their preview; a domain or AS number without one is "not looked up yet".
 */
export function previewText(target: Pick<OptOutRequestTarget, 'kind' | 'value' | 'preview'>): string {
  const preview = target.preview
  const parts: string[] = []
  switch (target.kind) {
    case 'ip':
    case 'cidr':
      parts.push(rangeText(target.kind, target.value))
      break
    case 'domain':
      if (preview?.addresses) parts.push(preview.addresses.length > 0 ? preview.addresses.map(stripEscapes).join(', ') : 'no addresses')
      break
    case 'asn':
      if (preview && preview.prefixCount !== null) {
        parts.push(`${plural(preview.prefixCount, 'prefix', 'prefixes')} · ${formatCount(preview.ipv4Addresses ?? 0)} IPv4 addresses`)
      }
      break
  }
  const error = resolutionErrorText(preview?.error)
  if (error) parts.push(`failed: ${error}`)
  if (parts.length === 0) return 'not looked up yet'
  return parts.join(' · ')
}

/** The first targets of a request (the table shows three) and how many more it has. */
export function visibleTargets<T>(targets: readonly T[], count = 3): { shown: T[]; more: number } {
  return { shown: targets.slice(0, count), more: Math.max(0, targets.length - count) }
}

/** The contact of a request: its email, else its name, else null (text the visitor wrote). */
export function requestContact(request: Pick<OptOutRequest, 'email' | 'name'>): string | null {
  const contact = request.email ?? request.name
  return contact ? stripEscapes(contact) : null
}

// ── broad selections (R26) ───────────────────────────────────────────────────

/** The warnings of a coverage that needs a confirmation (empty: none needed, as needsOptOutConfirmation). */
export function coverageWarningsOf(coverage: OptOutCoverage): string[] {
  const warnings: string[] = []
  if (coverage.ipv4Addresses > OPT_OUT_CONFIRM_IPV4_ADDRESSES) warnings.push(`This covers ${formatCount(coverage.ipv4Addresses)} IPv4 addresses`)
  if (coverage.ipv6Prefixes > 0) warnings.push('This includes an IPv6 range shorter than /32')
  if (coverage.asns > 0) warnings.push('AS numbers cover every prefix their operator announces')
  return warnings
}

/** The warnings of a selection that needs `confirm: true` (more than 65 536 IPv4 addresses, a short IPv6 range, an AS number). */
export function coverageWarnings(selection: readonly OptOutCoverageItem[]): string[] {
  return coverageWarningsOf(optOutCoverageOf(selection))
}

/** The coverage numbers of a 422 confirmationRequired answer (`details`), or null when they are missing. */
export function coverageFromDetails(details: Record<string, unknown>): OptOutCoverage | null {
  const { ipv4Addresses, ipv6Prefixes, asns } = details
  if (typeof ipv4Addresses !== 'number' || typeof ipv6Prefixes !== 'number' || typeof asns !== 'number') return null
  return { ipv4Addresses, ipv6Prefixes, asns }
}

// ── approvals ────────────────────────────────────────────────────────────────

/**
 * Whether a target's addresses are blocked by default: always, except for a domain whose preview has a CNAME chain
 * that leaves it (its addresses may serve other sites, R22).
 */
export function defaultBlockAddresses(target: Pick<OptOutRequestTarget, 'kind' | 'preview'>): boolean {
  return !(target.kind === 'domain' && (target.preview?.cname?.length ?? 0) > 0)
}

/** The admin's choice for one target of a request (same order as the request's targets). */
export interface ApproveChoice {
  selected: boolean
  blockAddresses: boolean
}

type ApproveTarget = Pick<OptOutRequestTarget, 'kind' | 'value' | 'preview'>

/** The choices of a dialog that opens: every target selected, each domain's switch at its default. */
export function defaultApproveChoices(targets: readonly ApproveTarget[]): ApproveChoice[] {
  return targets.map((target) => ({ selected: true, blockAddresses: defaultBlockAddresses(target) }))
}

/**
 * The choices once a fresher copy of the request arrived (`next`; the dialog opened with `previous`, a list row that may
 * predate the previews): a domain switch that still shows the default of `previous` takes the default of `next`, so a
 * CNAME chain the preview found meanwhile turns address blocking off; a switch the admin changed and every checkbox stay.
 */
export function rebaseApproveChoices(previous: readonly ApproveTarget[], next: readonly ApproveTarget[], choices: readonly ApproveChoice[]): ApproveChoice[] {
  return next.map((target, index) => {
    const before = previous[index]
    const choice = choices[index]
    if (!choice || !before || before.kind !== target.kind || before.value !== target.value)
      return { selected: true, blockAddresses: defaultBlockAddresses(target) }
    if (target.kind !== 'domain' || choice.blockAddresses !== defaultBlockAddresses(before)) return { ...choice }
    return { ...choice, blockAddresses: defaultBlockAddresses(target) }
  })
}

/** The body of approveOptOutRequest as the UI sends it (the raw target values; the server canonicalizes). */
export interface ApproveRequestInput {
  targets?: { value: string; blockAddresses?: boolean }[]
  note?: string
  confirm?: true
}

/**
 * The approval body: `targets` when not every target is selected or the request has a domain, whose switch the body
 * always states (the server's default comes from its stored preview, which may be newer than the one the dialog showed),
 * else none (the server takes every target); the trimmed note when there is one, and `confirm` when the admin confirmed
 * a broad selection. `indexes[i]` is the request target of the server's issue path `targets.<i>.value`.
 */
export function approveRequestBody(
  targets: readonly ApproveTarget[],
  choices: readonly ApproveChoice[],
  options: { note?: string; confirm?: boolean } = {},
): { body: ApproveRequestInput; indexes: number[] } {
  const body: ApproveRequestInput = {}
  const explicit = targets.some((target, index) => !choices[index]?.selected || target.kind === 'domain')
  let indexes = targets.map((_, index) => index)
  if (explicit) {
    indexes = indexes.filter((index) => choices[index]?.selected)
    body.targets = indexes.map((index) => {
      const target = targets[index]!
      return target.kind === 'domain' ? { value: target.value, blockAddresses: choices[index]!.blockAddresses } : { value: target.value }
    })
  }
  const note = options.note?.trim()
  if (note) body.note = note
  if (options.confirm) body.confirm = true
  return { body, indexes }
}

/** The request target an issue path (`targets.<i>.value` or `targets.<i>`) names, or null. */
export function issueTargetIndex(path: string, indexes: readonly number[]): number | null {
  const match = /^targets\.(\d+)(?:\.|$)/.exec(path)
  if (!match) return null
  return indexes[Number(match[1])] ?? null
}

// ── export and import of the list ────────────────────────────────────────────

/** One entry of importOptOuts as the dashboard sends it: the canonical value (the server parses it again). */
export interface ImportOptOutEntryInput {
  value: string
  kind?: OptOutTargetKind
  blockAddresses?: boolean
  note?: string | null
}

/** The body of importOptOuts as the dashboard sends it. */
export interface ImportOptOutsInput {
  optOuts: ImportOptOutEntryInput[]
  confirm?: true
}

/** One entry of an import the dialog read: what it sends, the target the value parses to and where the input has it. */
export interface OptOutImportDraftEntry {
  /** "Line <n>" of text, "Entry <n>" of JSON (1-based) */
  place: string
  /** a plain target (a line of text, a string of a JSON array): the dialog's address blocking and note apply to it */
  plain: boolean
  entry: ImportOptOutEntryInput
  target: OptOutTarget
}

/** What the import dialog read from a file or the field. */
export interface OptOutImportDraft {
  format: 'json' | 'text'
  entries: OptOutImportDraftEntry[]
  /** what keeps the input from being sent: "Line <n>: …", "Entry <n>: …" or a problem of the whole input */
  issues: string[]
}

/** What to do with a list beyond OPT_OUT_IMPORT_MAX_ENTRIES (the list itself may hold more; the CLI sends it in parts). */
const IMPORT_LIMIT_REMEDY = ': split the list, or import it with scantor opt-outs import, which sends it in parts.'

/** The fields of an entry of an export file; `createdAt` and `updatedAt` are read and not sent (the import ignores them). */
const IMPORT_ENTRY_FIELDS = new Set(['value', 'kind', 'blockAddresses', 'note', 'createdAt', 'updatedAt'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The entries of an export file (an object with `optOuts`) or of a JSON array, or the problem of the input. */
function importItems(json: unknown): { items: unknown[] } | { problem: string } {
  if (Array.isArray(json)) return { items: json }
  if (!isPlainObject(json)) return { problem: 'The JSON must be an export file of the opt-out list or an array of entries.' }
  if (json.format !== undefined && json.format !== OPT_OUT_EXPORT_FILE_FORMAT) return { problem: 'The JSON is not an export file of the opt-out list.' }
  if (json.version !== undefined && json.version !== OPT_OUT_EXPORT_FILE_VERSION) {
    return { problem: `The export file has another version; this master reads version ${OPT_OUT_EXPORT_FILE_VERSION}.` }
  }
  if (!Array.isArray(json.optOuts)) return { problem: 'The export file has no optOuts list.' }
  return { items: json.optOuts }
}

/** One entry of JSON input: a target, or an entry of an export file (its fields checked like the server's schema). */
function readImportItem(item: unknown, place: string): { entry: OptOutImportDraftEntry } | { issue: string } {
  if (typeof item === 'string') {
    const parsed = parseOptOutTarget(item)
    if (!parsed.ok) return { issue: `${place}: ${parsed.message}` }
    return { entry: { place, plain: true, entry: { value: parsed.target.value }, target: parsed.target } }
  }
  if (!isPlainObject(item)) return { issue: `${place}: must be a target or an object with its value` }
  const unknown = Object.keys(item).find((key) => !IMPORT_ENTRY_FIELDS.has(key))
  if (unknown !== undefined) return { issue: `${place}: unknown field ${unknown.slice(0, 40)}` }
  if (typeof item.value !== 'string') return { issue: `${place}: value must be a string` }
  const parsed = parseOptOutTarget(item.value)
  if (!parsed.ok) return { issue: `${place}: ${parsed.message}` }
  const entry: ImportOptOutEntryInput = { value: parsed.target.value }
  if (item.kind !== undefined) {
    if (item.kind !== parsed.target.kind) return { issue: `${place}: kind does not match the kind of the value (${parsed.target.kind})` }
    entry.kind = parsed.target.kind
  }
  if (item.blockAddresses !== undefined) {
    if (typeof item.blockAddresses !== 'boolean') return { issue: `${place}: blockAddresses must be true or false` }
    entry.blockAddresses = item.blockAddresses
  }
  if (item.note === null) entry.note = null
  else if (item.note !== undefined) {
    const length = typeof item.note === 'string' ? item.note.trim().length : 0
    if (length < 1 || length > OPT_OUT_NOTE_MAX_LENGTH) return { issue: `${place}: note must have 1 to ${formatCount(OPT_OUT_NOTE_MAX_LENGTH)} characters` }
    entry.note = item.note as string
  }
  return { entry: { place, plain: false, entry, target: parsed.target } }
}

/** One target per line with the shared parser; `#` lines are comments (as for the CLI), blank lines are skipped. */
function readImportLines(text: string): OptOutImportDraft {
  const lines = text
    .split(/\r?\n/)
    .map((line) => (line.trim().startsWith('#') ? '' : line))
    .join('\n')
  const parsed = parseOptOutTargetLines(lines, OPT_OUT_IMPORT_MAX_ENTRIES)
  return {
    format: 'text',
    entries: parsed.targets.map(({ line, target }) => ({ place: `Line ${line}`, plain: true, entry: { value: target.value }, target })),
    issues: parsed.issues.map((issue) =>
      issue.line === 0
        ? `An import takes at most ${formatCount(OPT_OUT_IMPORT_MAX_ENTRIES)} targets${IMPORT_LIMIT_REMEDY}`
        : `Line ${issue.line}: ${issue.message}`,
    ),
  }
}

/**
 * Reads the input of an import as the CLI does: JSON when it starts with `{` (an export file of the opt-out list) or
 * `[` (an array of its entries or of targets), else one target per line (repeated targets once). Every value goes
 * through the shared parser, so refused entries show before anything is sent; the server checks everything again.
 */
export function readOptOutImport(content: string): OptOutImportDraft {
  const text = content.replace(/^\uFEFF/, '')
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return readImportLines(text)
  let json: unknown
  try {
    json = JSON.parse(trimmed)
  } catch {
    return { format: 'json', entries: [], issues: ['The input is not valid JSON.'] }
  }
  const read = importItems(json)
  if ('problem' in read) return { format: 'json', entries: [], issues: [read.problem] }
  if (read.items.length > OPT_OUT_IMPORT_MAX_ENTRIES) {
    return {
      format: 'json',
      entries: [],
      issues: [
        `The input has ${formatCount(read.items.length)} entries; an import takes at most ${formatCount(OPT_OUT_IMPORT_MAX_ENTRIES)}${IMPORT_LIMIT_REMEDY}`,
      ],
    }
  }
  const draft: OptOutImportDraft = { format: 'json', entries: [], issues: [] }
  for (const [index, item] of read.items.entries()) {
    const result = readImportItem(item, `Entry ${index + 1}`)
    if ('issue' in result) draft.issues.push(result.issue)
    else draft.entries.push(result.entry)
  }
  return draft
}

const KIND_COUNT_WORDS: Readonly<Record<OptOutTargetKind, readonly [string, string]>> = {
  ip: ['IP address', 'IP addresses'],
  cidr: ['CIDR range', 'CIDR ranges'],
  domain: ['domain', 'domains'],
  asn: ['AS number', 'AS numbers'],
}

/** The distinct targets of an import by kind, as "3 targets: 2 domains, 1 IP address" (entries of one target merge). */
export function optOutImportSummary(draft: Pick<OptOutImportDraft, 'entries'>): string {
  const kinds = new Map<string, OptOutTargetKind>()
  for (const { target } of draft.entries) kinds.set(`${target.kind} ${target.value}`, target.kind)
  const counts = new Map<OptOutTargetKind, number>()
  for (const kind of kinds.values()) counts.set(kind, (counts.get(kind) ?? 0) + 1)
  const parts = OPT_OUT_TARGET_KINDS.filter((kind) => counts.has(kind)).map((kind) => plural(counts.get(kind)!, ...KIND_COUNT_WORDS[kind]))
  return parts.length === 0 ? 'No targets' : `${plural(kinds.size, 'target')}: ${parts.join(', ')}`
}

/**
 * The targets of an import as a selection for the coverage warnings, as if every one were new (the server counts only
 * the new ones, so it may need no confirmation); `blockAddresses` is the dialog's switch for plain targets.
 */
export function optOutImportCoverage(draft: Pick<OptOutImportDraft, 'entries'>, blockAddresses: boolean): OptOutCoverageItem[] {
  const items = new Map<string, OptOutCoverageItem>()
  for (const { target, plain, entry } of draft.entries) {
    const block = target.kind !== 'domain' || (plain ? blockAddresses : (entry.blockAddresses ?? true))
    const key = `${target.kind} ${target.value}`
    const seen = items.get(key)
    if (seen) seen.blockAddresses ||= block
    else items.set(key, { kind: target.kind, value: target.value, blockAddresses: block })
  }
  return [...items.values()]
}

/**
 * The body of importOptOuts: every entry in input order (the server merges repeated targets); plain targets get the
 * dialog's address blocking (domains) and its trimmed note, entries of an export file keep theirs; `confirm` once the
 * admin confirmed a broad selection.
 */
export function optOutImportBody(
  draft: Pick<OptOutImportDraft, 'entries'>,
  options: { blockAddresses: boolean; note?: string; confirm?: boolean },
): ImportOptOutsInput {
  const note = options.note?.trim()
  const optOuts = draft.entries.map(({ plain, entry, target }) => {
    if (!plain) return entry
    return { ...entry, ...(target.kind === 'domain' ? { blockAddresses: options.blockAddresses } : {}), ...(note ? { note } : {}) }
  })
  return options.confirm ? { optOuts, confirm: true } : { optOuts }
}

/**
 * An issue of a refused import named by its entry: the server's path `optOuts.<i>` (and a field other than the value)
 * as "Line 4: …", "Entry 2: note: …" from the `places` of the entries sent; any other path stays as it is.
 */
export function optOutImportIssueText(issue: { path: string; message: string }, places: readonly string[]): string {
  const match = /^optOuts\.(\d+)(?:\.(.+))?$/.exec(issue.path)
  const place = match ? places[Number(match[1])] : undefined
  if (!match || !place) return issue.path ? `${issue.path}: ${issue.message}` : issue.message
  const field = match[2]
  return field && field !== 'value' ? `${place}: ${field}: ${issue.message}` : `${place}: ${issue.message}`
}

// ── links between requests and opt-outs ──────────────────────────────────────

/**
 * The request a dialog shows for `optOutRequestId`: the copy it loaded, else the list row it was opened from, but none
 * once the read of that id answered 404 (the request was deleted or expired: a stale row must not offer its actions).
 */
export function shownOptOutRequest<T extends { id: string }>(
  optOutRequestId: string | null,
  loaded: T | null | undefined,
  initial: T | null | undefined,
  notFound: boolean,
): T | null {
  if (!optOutRequestId || notFound) return null
  if (loaded?.id === optOutRequestId) return loaded
  return initial?.id === optOutRequestId ? initial : null
}

/** The opt-out list searched for one opt-out (the request dialog's links: they carry no `request`, so it closes). */
export function optOutListLocation(optOut: Pick<OptOutSummary, 'value'>): { path: string; query: { tab: 'list'; q: string } } {
  return { path: '/admin/opt-outs', query: { tab: 'list', q: optOut.value } }
}

/** The opt-outs of an approved request in `optOutIds` order: each with its kind and value, null once it was removed. */
export function linkedOptOuts(request: Pick<OptOutRequest, 'optOutIds' | 'optOuts'>): { id: string; optOut: OptOutSummary | null }[] {
  const byId = new Map(request.optOuts.map((optOut) => [optOut.id, optOut]))
  return request.optOutIds.map((id) => ({ id, optOut: byId.get(id) ?? null }))
}

/** The request dialog of an opt-out's request, or null without a request or once it was deleted (`optOutRequestState`). */
export function optOutRequestLink(optOut: Pick<OptOut, 'optOutRequestId' | 'optOutRequestState'>): string | null {
  if (!optOut.optOutRequestId || !optOut.optOutRequestState) return null
  return `/admin/opt-outs?tab=requests&request=${encodeURIComponent(optOut.optOutRequestId)}`
}

// ── the disclaimer page ──────────────────────────────────────────────────────

/** Why the disclaimer page is not published (empty while it is). */
export function disclaimerUnpublishedReasons(disclaimer: Pick<Disclaimer, 'url' | 'enabled' | 'content'>): string[] {
  const reasons: string[] = []
  if (disclaimer.url === null) reasons.push('SCANTOR_DISCLAIMER_URL is empty')
  if (!disclaimer.enabled) reasons.push('disabled')
  if (disclaimer.content.trim() === '') reasons.push('the content is empty')
  return reasons
}

/** Whether the opt-out form takes requests, and why not. */
export function optOutFormStatus(disclaimer: Pick<Disclaimer, 'published' | 'formActive'>): { active: boolean; text: string } {
  if (disclaimer.formActive) return { active: true, text: 'Opt-out form active' }
  if (!disclaimer.published) return { active: false, text: 'Opt-out form inactive: the page is not published' }
  return { active: false, text: 'Opt-out form inactive: the content has no {{optOutForm}}' }
}

// ── node reports ─────────────────────────────────────────────────────────────

/** The details of a node's opt-out report: the enforced revision, what the table holds and the networks it covers. */
export function nodeOptOutSummary(report: Pick<NodeOptOutReport, 'state' | 'revision' | 'v4' | 'v6' | 'domains' | 'networks'>): string {
  if (report.state === 'disabled') return 'no opt-out table'
  const parts = [
    report.revision === null ? 'no revision enforced' : `revision ${report.revision}`,
    `${plural(report.v4, 'IPv4 prefix', 'IPv4 prefixes')}, ${plural(report.v6, 'IPv6 prefix', 'IPv6 prefixes')}, ${plural(report.domains, 'domain')}`,
  ]
  if (report.networks.length > 0) parts.push(`on ${report.networks.map(stripEscapes).join(', ')}`)
  return parts.join(' · ')
}

/** "refuses <n> opted-out domains" of a node resolver that refuses any, else null. */
export function resolverOptOutText(stats: Pick<NodeResolverStats, 'optOutDomains' | 'blocked'> | null | undefined): string | null {
  if (!stats || !(stats.optOutDomains > 0)) return null
  const text = `refuses ${plural(stats.optOutDomains, 'opted-out domain')}`
  return stats.blocked > 0 ? `${text} · ${plural(stats.blocked, 'query', 'queries')} refused` : text
}
