import { z } from 'zod'
import { OPT_OUT_EXPORT_FORMATS, OPT_OUT_REQUEST_STATES, OPT_OUT_TARGET_KINDS } from '../utils/enums'
import { formatRange, maskRange, parseCidr } from '../utils/ip'
import {
  OPT_OUT_IMPORT_MAX_ENTRIES,
  OPT_OUT_REQUEST_MAX_TARGETS,
  OPT_OUT_TARGET_INPUT_MAX_LENGTH,
  type OptOutTarget,
  parseOptOutTarget,
} from '../utils/opt-out-targets'
import { pageQueryShape, qBoolean, text } from './common'

// Request schemas of the `opt-outs` tag (docs/api.md): opt-outs, opt-out requests, the blocklist and checks, and the
// export and import of the list. Every target goes through parseOptOutTarget (shared/utils/opt-out-targets.ts), so the
// API, the CLI, MCP, the opt-out form and imports refuse and canonicalize targets alike.

export { OPT_OUT_IMPORT_MAX_ENTRIES, OPT_OUT_IMPORT_MAX_ISSUES, OPT_OUT_REQUEST_MAX_TARGETS } from '../utils/opt-out-targets'
export const OPT_OUT_NAME_MAX_LENGTH = 200
export const OPT_OUT_EMAIL_MAX_LENGTH = 254
export const OPT_OUT_MESSAGE_MAX_LENGTH = 2000
export const OPT_OUT_NOTE_MAX_LENGTH = 1000
export const OPT_OUT_TARGETS_TEXT_MAX_LENGTH = 8192
export const OPT_OUT_USER_AGENT_MAX_LENGTH = 512
export const OPT_OUT_QUERY_MAX_LENGTH = 253

/** A raw target string, parsed and canonicalized; a refusal is one issue with the parser's message. */
export const optOutTargetInput = () =>
  z
    .string()
    .max(OPT_OUT_TARGET_INPUT_MAX_LENGTH)
    .transform((value, ctx): OptOutTarget => {
      const parsed = parseOptOutTarget(value)
      if (!parsed.ok) {
        ctx.addIssue({ code: 'custom', message: parsed.message })
        return z.NEVER
      }
      return parsed.target
    })

export const optOutIdParams = z.strictObject({ optOutId: z.uuid() })
export const optOutRequestIdParams = z.strictObject({ optOutRequestId: z.uuid() })

const query = () => z.string().trim().min(1).max(OPT_OUT_QUERY_MAX_LENGTH)

/** An IPv4 /24 or IPv6 /48 in canonical form (the `clientBlock` of a request). */
const clientBlock = () =>
  z
    .string()
    .max(64)
    .refine((value) => {
      const range = parseCidr(value)
      return range !== null && formatRange(maskRange(range)) === value && range.bits === (range.bytes.length === 4 ? 24 : 48)
    }, 'must be a canonical IPv4 /24 or IPv6 /48')

export const listOptOutsQuery = z.strictObject({ ...pageQueryShape, kind: z.enum(OPT_OUT_TARGET_KINDS).optional(), q: query().optional() })
export type ListOptOutsQuery = z.infer<typeof listOptOutsQuery>

/** An absent state lists every state. */
export const listOptOutRequestsQuery = z.strictObject({
  ...pageQueryShape,
  state: z.enum(OPT_OUT_REQUEST_STATES).optional(),
  q: query().optional(),
  clientBlock: clientBlock().optional(),
})
export type ListOptOutRequestsQuery = z.infer<typeof listOptOutRequestsQuery>

/** The bulk delete: only the pending requests of one client block. */
export const deleteOptOutRequestsQuery = z.strictObject({ state: z.literal('pending'), clientBlock: clientBlock() })
export type DeleteOptOutRequestsQuery = z.infer<typeof deleteOptOutRequestsQuery>

const note = () => text(OPT_OUT_NOTE_MAX_LENGTH)
/** Confirms a selection that adds broad coverage (422 confirmationRequired without it). */
const confirm = () => z.boolean().optional()

/** `blockAddresses` is accepted for every kind and ignored (stored true) for ip, cidr and asn. */
export const createOptOutBody = z.strictObject({
  target: optOutTargetInput(),
  blockAddresses: z.boolean().optional(),
  note: note().optional(),
  confirm: confirm(),
})
export type CreateOptOutBody = z.infer<typeof createOptOutBody>

/** `note: null` clears the note. */
export const updateOptOutBody = z
  .strictObject({
    blockAddresses: z.boolean().optional(),
    note: note().nullable().optional(),
  })
  .refine((body) => body.blockAddresses !== undefined || body.note !== undefined, 'at least one of blockAddresses or note is required')
export type UpdateOptOutBody = z.infer<typeof updateOptOutBody>

/** Without `targets`, an approval takes every target of the request. */
export const approveOptOutRequestBody = z
  .strictObject({
    targets: z
      .array(z.strictObject({ value: optOutTargetInput(), blockAddresses: z.boolean().optional() }))
      .min(1)
      .max(OPT_OUT_REQUEST_MAX_TARGETS)
      .optional(),
    note: note().optional(),
    confirm: confirm(),
  })
  .superRefine((body, ctx) => {
    const seen = new Set<string>()
    for (const [index, entry] of (body.targets ?? []).entries()) {
      // A value that failed to parse already has its issue.
      const target = entry.value as OptOutTarget | undefined
      if (typeof target?.kind !== 'string') continue
      const key = `${target.kind} ${target.value}`
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['targets', index, 'value'], message: 'duplicate target' })
      seen.add(key)
    }
  })
export type ApproveOptOutRequestBody = z.infer<typeof approveOptOutRequestBody>

export const rejectOptOutRequestBody = z.strictObject({ note: note().optional() })
export type RejectOptOutRequestBody = z.infer<typeof rejectOptOutRequestBody>

export const checkOptOutBody = z.strictObject({ target: optOutTargetInput() })
export type CheckOptOutBody = z.infer<typeof checkOptOutBody>

export const getOptOutBlocklistQuery = z.strictObject({ prefixes: qBoolean().optional() })
export type GetOptOutBlocklistQuery = z.infer<typeof getOptOutBlocklistQuery>

/** `full` (default true) re-resolves every domain and AS number; false only the pending and failed ones. */
export const refreshOptOutsBody = z.strictObject({ full: z.boolean().optional() })
export type RefreshOptOutsBody = z.infer<typeof refreshOptOutsBody>

// ── export and import ───────────────────────────────────────────────────────

/** `format` and `version` of the JSON export file (OptOutExportFile). */
export const OPT_OUT_EXPORT_FILE_FORMAT = 'scantor-opt-outs'
export const OPT_OUT_EXPORT_FILE_VERSION = 1
/** Room for an ISO timestamp of an export entry (accepted and ignored by an import). */
const EXPORT_TIMESTAMP_MAX_LENGTH = 64

export const exportOptOutsQuery = z.strictObject({ format: z.enum(OPT_OUT_EXPORT_FORMATS).default('json') })
export type ExportOptOutsQuery = z.infer<typeof exportOptOutsQuery>

/**
 * One entry of an import: an entry of an export file as it is, or a raw target with optional settings. `kind`, when
 * given, must be the kind the value parses to; `createdAt` and `updatedAt` are accepted and ignored.
 */
const importOptOutEntry = () =>
  z
    .strictObject({
      value: optOutTargetInput(),
      kind: z.enum(OPT_OUT_TARGET_KINDS).optional(),
      blockAddresses: z.boolean().optional(),
      note: note().nullable().optional(),
      createdAt: z.string().max(EXPORT_TIMESTAMP_MAX_LENGTH).optional(),
      updatedAt: z.string().max(EXPORT_TIMESTAMP_MAX_LENGTH).optional(),
    })
    .superRefine((entry, ctx) => {
      if (entry.kind !== undefined && entry.kind !== entry.value.kind) {
        ctx.addIssue({ code: 'custom', path: ['kind'], message: `does not match the kind of the value (${entry.value.kind})` })
      }
    })

/**
 * The entries of an import (at most OPT_OUT_IMPORT_MAX_ENTRIES). Entries with the same target are merged by the
 * service, never refused; `blockAddresses` applies to domains (default true) like createOptOut's.
 */
export const importOptOutsBody = z.strictObject({
  optOuts: z.array(importOptOutEntry()).min(1).max(OPT_OUT_IMPORT_MAX_ENTRIES),
  confirm: confirm(),
})
export type ImportOptOutsBody = z.infer<typeof importOptOutsBody>
