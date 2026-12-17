import type { ExportLinkCommands, ExportLinks, ExportObjectRef } from '#shared/types/export-links'
import { EXPORT_LINK_CUT_DIRS } from '#shared/utils/export-paths'
import type { ExportDoc, ExportParquetDoc, ObjectRefDoc } from '../../types/documents'
import { type Config, useConfig } from '../../utils/config'
import { apiError } from '../../utils/errors'
import { exportLinkBase, mintExportLinkToken } from '../../utils/export-links'
import { type Logger, useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { isoDate } from '../../utils/serialize'
import { forgetExportLinkAccess } from './link-access'

// Export links of parquet exports (docs/api.md §2 ExportLinks, §9; security.md DL-8, DL-13): getExportLinks mints the
// caller's link token for the export's current link epoch on every call (links are never stored) and returns the link
// with copyable commands; the token records whether the caller had admin power (an admin's editor key has none), so
// /dl grants admin access only to a link minted with it. revokeExportLinks bumps the epoch, which ends every link of
// the export at its next request.
// Links always use SCANTOR_PUBLIC_URL (also for a tunnel request: /dl is refused through the tunnel) and appear in no
// other representation. Both operations are logged with the user, never with the link.

/** The characters a link base and a directory may hold: inside single quotes they are never special to a shell. */
const SHELL_SAFE = /^[A-Za-z0-9:/._~[\]-]+$/

/** An export whose links can be issued: a ready parquet export with its final objects. */
type LinkableExport = ExportDoc & { parquet: ExportParquetDoc & { final: NonNullable<ExportParquetDoc['final']> } }

/** 409 invalidState unless the export is a ready parquet export that has not expired. */
export function assertLinkable(doc: ExportDoc, now: Date = new Date()): asserts doc is LinkableExport {
  if (doc.format !== 'parquet' || doc.state !== 'ready' || doc.expiresAt.getTime() <= now.getTime()) {
    throw apiError('invalidState', 'download links exist only for a ready parquet export that has not expired', {
      format: doc.format,
      state: doc.state,
    })
  }
  // A ready parquet export always has its final objects (finalize sets them with the state).
  if (!doc.parquet?.final) throw new Error(`parquet export ${doc._id} is ready without its final objects`)
}

function objectRef(ref: ObjectRefDoc): ExportObjectRef {
  return { path: ref.path, bytes: ref.bytes, sha256: ref.sha256 }
}

/**
 * The copyable commands of a link (docs/guide/exports.md): `B` is the base, `D` the directory. wget gets the secret base
 * with `-B` and the relative lists stay secret-free; aria2c gets it through sed, which prefixes every URI line of a list
 * (option lines start with whitespace). The verify command checks the files' `.sha256` lists only when one of them
 * names a file: `verifiable` listed files have a checksum (default: every listed file), and sha256sum refuses an input
 * without a checksum line. verifyTables checks `SHA256SUMS` alone, the check of a download of wgetTables.
 */
export function exportLinkCommands(
  links: Pick<ExportLinks, 'exportId' | 'base' | 'directory' | 'files'>,
  verifiable: number = links.files.listed,
): ExportLinkCommands {
  const { base: b, directory: d } = links
  if (!SHELL_SAFE.test(b) || !SHELL_SAFE.test(d)) throw new Error('the export link holds characters a shell command cannot quote')
  const wget = `wget -nv -c -x -nH --cut-dirs=${EXPORT_LINK_CUT_DIRS} -B '${b}'`
  const prefix = `sed 's|^[^[:space:]]|${b}&|'`
  const aria2c = '--auto-file-renaming=false --allow-overwrite=true --check-integrity=true'
  return {
    wgetTables: `(mkdir -p '${d}' && cd '${d}' && ${wget} -i '${b}o/index.txt')`,
    wget:
      `(mkdir -p '${d}' && cd '${d}' && ${wget} -i '${b}o/index.txt' || exit 1; rc=0; ` +
      `for l in lists/files-*.txt; do [ -e "$l" ] || continue; ${wget} -i "$l" || rc=1; done; exit $rc)`,
    aria2c:
      `(mkdir -p '${d}' && cd '${d}' && curl -fsSL '${b}o/index.aria2' | ${prefix} | aria2c -i - -d . -c -j 8 ${aria2c} || exit 1; rc=0; ` +
      `for l in lists/files-*.aria2; do [ -e "$l" ] || continue; ${prefix} "$l" | aria2c -i - -d . -c -j 16 ${aria2c} --max-tries=5 || rc=1; done; exit $rc)`,
    cli: `scantor exports download ${links.exportId} --files`,
    verify:
      verifiable > 0
        ? `(cd '${d}' && sha256sum -c --quiet SHA256SUMS && cat lists/files-*.sha256 | sha256sum -c --quiet -)`
        : `(cd '${d}' && sha256sum -c --quiet SHA256SUMS)`,
    verifyTables: `(cd '${d}' && sha256sum -c --quiet SHA256SUMS)`,
    duckdb: `duckdb -c "SELECT status, count(*) AS analyses FROM '${d}/tables/analyses/*.parquet' GROUP BY ALL ORDER BY ALL"`,
  }
}

/**
 * The ExportLinks of `userId` for a linkable export, on the public URL (deterministic per export, user, epoch and admin
 * power). `adminPower` is the caller's effective admin power (`principal.isAdmin`).
 */
export function toExportLinks(
  doc: LinkableExport,
  userId: string,
  config: Pick<Config, 'publicUrl' | 's3PublicUrl'> = useConfig(),
  adminPower = false,
): ExportLinks {
  const base = exportLinkBase(config.publicUrl, doc._id, mintExportLinkToken(doc._id, userId, doc.linkEpoch ?? 0, undefined, { adminPower }))
  const { final, totals } = doc.parquet
  const links = {
    exportId: doc._id,
    base,
    index: `${base}o/index.txt`,
    indexAria2: `${base}o/index.aria2`,
    manifest: objectRef(final.manifest),
    sums: objectRef(final.sums),
    expiresAt: isoDate(doc.expiresAt),
    cutDirs: EXPORT_LINK_CUT_DIRS,
    directory: `scantor-export-${doc._id.slice(0, 8)}`,
    // an origin already (config.ts parseOrigin): where every link redirects to
    filesOrigin: new URL(config.s3PublicUrl).origin,
    parts: doc.parquet.partCount,
    files: { listed: totals.listed, bytes: totals.listedBytes },
  } satisfies Omit<ExportLinks, 'commands'>
  return { ...links, commands: exportLinkCommands(links, totals.listed - totals.unverifiable) }
}

const defaultLog = useLogger('exports')

/**
 * getExportLinks: the caller's links of an export it can read (loadOwned), logged as issued. `adminPower` is the
 * caller's effective admin power: only then does /dl let the link reach an export outside the user's spaces.
 */
export function issueExportLinks(
  doc: ExportDoc,
  userId: string,
  options: { adminPower?: boolean; requestId?: string; log?: Logger; config?: Config } = {},
): ExportLinks {
  assertLinkable(doc)
  const adminPower = options.adminPower === true
  const links = toExportLinks(doc, userId, options.config ?? useConfig(), adminPower)
  ;(options.log ?? defaultLog).info('export links issued', {
    exportId: doc._id,
    scanId: doc.scanId,
    userId,
    epoch: doc.linkEpoch ?? 0,
    adminPower,
    requestId: options.requestId,
  })
  return links
}

/**
 * revokeExportLinks: bumps the link epoch of a parquet export (queued, running or ready), so every link issued before
 * answers 410 at its next request (in this process at once, elsewhere within the decision cache's TTL). 404 when the
 * export disappeared meanwhile, 409 invalidState for another format or a failed export.
 */
export async function revokeExportLinks(doc: ExportDoc, userId: string, options: { requestId?: string; log?: Logger; now?: Date } = {}): Promise<number> {
  if (doc.format !== 'parquet' || doc.state === 'failed') {
    throw apiError('invalidState', 'download links can be revoked only for a queued, running or ready parquet export', {
      format: doc.format,
      state: doc.state,
    })
  }
  const updated = await useCollections().exports.findOneAndUpdate(
    { _id: doc._id, format: 'parquet' },
    { $inc: { linkEpoch: 1 }, $set: { updatedAt: options.now ?? new Date() } },
    { returnDocument: 'after', projection: { linkEpoch: 1 } },
  )
  if (!updated) throw apiError('notFound', 'export not found')
  forgetExportLinkAccess({ exportId: doc._id })
  const epoch = updated.linkEpoch ?? 0
  ;(options.log ?? defaultLog).info('export links revoked', { exportId: doc._id, scanId: doc.scanId, userId, epoch, requestId: options.requestId })
  return epoch
}
