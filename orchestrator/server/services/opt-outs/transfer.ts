import type { Filter } from 'mongodb'
import { type ImportOptOutsBody, OPT_OUT_EXPORT_FILE_FORMAT, OPT_OUT_EXPORT_FILE_VERSION, OPT_OUT_IMPORT_MAX_ISSUES } from '#shared/schemas/opt-outs'
import type { OptOutExportFile, OptOutImportItem, OptOutImportResult } from '#shared/types/opt-outs'
import type { OptOutExportFormat, OptOutTargetKind } from '#shared/utils/enums'
import type { OptOutDoc } from '../../types/documents'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import type { UserPrincipal } from '../../utils/principal'
import { isoDate } from '../../utils/serialize'
import { type AdditionContext, checkAddition, entriesChanged, mergeIntoOptOut, type Selected, upsertOptOut } from './index'
import { forEachLimit } from './sources'

// The export and the import of the opt-out list (docs/api.md tag opt-outs). An export holds what an import needs (kind,
// value, blockAddresses, note and the two timestamps), never ids, request links, admins or resolutions: those are
// derived again or belong to this master. An import goes through the parser and the checks of every other admin
// channel: it is validated as a whole (nothing is written when one entry is refused), entries with the same target are
// merged, and it only adds: a new target is inserted, an existing opt-out at most starts blocking addresses or gets the
// note it lacked, nothing is weakened or deleted. One change is recorded after the writes, also when nothing changed,
// so a retried import whose first record failed is still compiled.

const log = useLogger('opt-outs')

/** Writes of an import at once (an upsert and at most two conditional updates each). */
const IMPORT_WRITE_CONCURRENCY = 16

const EXPORT_CONTENT_TYPES: Record<OptOutExportFormat, string> = { json: 'application/json', text: 'text/plain; charset=utf-8' }
const EXPORT_EXTENSIONS: Record<OptOutExportFormat, string> = { json: 'json', text: 'txt' }

/** `exportOptOuts` as JSON: every opt-out by kind and value (the unique index, so the order is stable). */
export async function exportOptOuts(now = new Date()): Promise<OptOutExportFile> {
  const docs = await useCollections()
    .optOuts.find({}, { projection: { _id: 0, kind: 1, value: 1, blockAddresses: 1, note: 1, createdAt: 1, updatedAt: 1 } })
    .sort({ kind: 1, value: 1 })
    .toArray()
  return {
    format: OPT_OUT_EXPORT_FILE_FORMAT,
    version: OPT_OUT_EXPORT_FILE_VERSION,
    exportedAt: isoDate(now),
    count: docs.length,
    optOuts: docs.map((doc) => ({
      kind: doc.kind,
      value: doc.value,
      blockAddresses: doc.blockAddresses,
      note: doc.note,
      createdAt: isoDate(doc.createdAt),
      updatedAt: isoDate(doc.updatedAt),
    })),
  }
}

/** The download of `exportOptOuts`: the JSON file (indented, for diffs) or one canonical value per line. */
export async function renderOptOutExport(format: OptOutExportFormat, now = new Date()): Promise<{ contentType: string; fileName: string; body: string }> {
  const file = await exportOptOuts(now)
  const body = format === 'json' ? `${JSON.stringify(file, null, 2)}\n` : file.optOuts.map((entry) => `${entry.value}\n`).join('')
  const day = file.exportedAt.slice(0, 10).replaceAll('-', '')
  return { contentType: EXPORT_CONTENT_TYPES[format], fileName: `scantor-opt-outs-${day}.${EXPORT_EXTENSIONS[format]}`, body }
}

/** One target of an import after the merge of its duplicates, with the note it carries. */
interface ImportTarget {
  selected: Selected
  note: string | null
}

/**
 * The targets of an import in file order, each at the index of its first entry: entries with the same target merge
 * (address blocking if any of them asks for it, the first note). `blockAddresses` applies to domains (default true).
 */
function importTargets(entries: ImportOptOutsBody['optOuts']): ImportTarget[] {
  const byKey = new Map<string, ImportTarget>()
  const targets: ImportTarget[] = []
  for (const [index, entry] of entries.entries()) {
    const target = entry.value
    const blockAddresses = target.kind === 'domain' ? (entry.blockAddresses ?? true) : true
    const note = entry.note ?? null
    const key = `${target.kind} ${target.value}`
    const seen = byKey.get(key)
    if (seen) {
      seen.selected.blockAddresses ||= blockAddresses
      seen.note ??= note
      continue
    }
    const item: ImportTarget = { selected: { index, target, blockAddresses, preview: null }, note }
    byKey.set(key, item)
    targets.push(item)
  }
  return targets
}

/** The existing opt-outs of the targets, one query (one `$in` per kind, on the unique index). */
async function existingOptOuts(targets: readonly ImportTarget[]): Promise<Map<string, Pick<OptOutDoc, '_id' | 'blockAddresses' | 'note'>>> {
  const valuesByKind = new Map<OptOutTargetKind, string[]>()
  for (const { selected } of targets) {
    const values = valuesByKind.get(selected.target.kind) ?? []
    values.push(selected.target.value)
    valuesByKind.set(selected.target.kind, values)
  }
  const clauses: Filter<OptOutDoc>[] = [...valuesByKind].map(([kind, values]) => ({ kind, value: { $in: values } }))
  const docs = await useCollections()
    .optOuts.find(clauses.length === 1 ? clauses[0]! : { $or: clauses }, { projection: { _id: 1, kind: 1, value: 1, blockAddresses: 1, note: 1 } })
    .toArray()
  return new Map(docs.map((doc) => [`${doc.kind} ${doc.value}`, doc]))
}

/**
 * `importOptOuts` (docs/api.md tag opt-outs): the checks of an addition over every target (a master host or a cap is
 * 400 with at most OPT_OUT_IMPORT_MAX_ISSUES issues; broad coverage of the targets that are new, or of DNS-only domains
 * that start blocking addresses, is 422 confirmationRequired without `confirm`), then the writes, then one recorded
 * change. A target that another writer inserts or deletes meanwhile is merged like an existing one or left deleted.
 */
export async function importOptOuts(admin: UserPrincipal, body: ImportOptOutsBody): Promise<OptOutImportResult> {
  const targets = importTargets(body.optOuts)
  const existing = await existingOptOuts(targets)
  const existingOf = (selected: Selected) => existing.get(`${selected.target.kind} ${selected.target.value}`)
  const fresh = (selected: Selected) => {
    const entry = existingOf(selected)
    return !entry || (selected.target.kind === 'domain' && selected.blockAddresses && !entry.blockAddresses)
  }
  await checkAddition(
    targets.map((target) => target.selected),
    fresh,
    body.confirm,
    (index) => `optOuts.${index}.value`,
    { maxIssues: OPT_OUT_IMPORT_MAX_ISSUES },
  )

  const now = new Date()
  const items: OptOutImportItem[] = new Array(targets.length)
  const positions = new Map(targets.map((target, position) => [target, position]))
  const abort = new AbortController()
  await forEachLimit(targets, IMPORT_WRITE_CONCURRENCY, abort.signal, async (target) => {
    const context: AdditionContext = { adminId: admin.user.id, now, note: target.note, fillNote: true, optOutRequestId: null }
    const { kind, value } = target.selected.target
    try {
      const entry = existingOf(target.selected)
      const written = entry
        ? { id: entry._id, outcome: (await mergeIntoOptOut(entry, target.selected, context)) ? ('updated' as const) : ('unchanged' as const) }
        : await upsertOptOut(target.selected, context)
      items[positions.get(target)!] = { id: written.id, kind, value, outcome: written.outcome }
    } catch (error) {
      // The other writers stop taking targets; a retry merges what was written and records the change.
      abort.abort()
      throw error
    }
  })
  await entriesChanged(now)

  const counts = { created: 0, updated: 0, unchanged: 0 }
  for (const item of items) counts[item.outcome]++
  log.info('opt-outs imported', { entries: body.optOuts.length, targets: targets.length, ...counts, by: admin.user.id })
  return { ...counts, items }
}
