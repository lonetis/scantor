import type { ExportLinkCommands, ExportLinks } from '#shared/types/export-links'
import type { Export } from '#shared/types/exports'
import type { ExportFormat } from '#shared/utils/enums'
import { formatCount } from './format'

// Exports of a scan (docs/ui.md §5.13.6; docs/api.md §2, §4.15): pure helpers of ExportModal, ExportsPanel,
// ExportLinksModal and useExports. A parquet export holds typed tables and download lists; its export links come only
// from getExportLinks, are a secret bound to the signed-in user and always name the public URL (never the tunnel URL).

/** The name of a format in prose and form labels. */
export function exportFormatLabel(format: ExportFormat): string {
  switch (format) {
    case 'jsonl':
      return 'JSON Lines'
    case 'csv':
      return 'CSV'
    case 'parquet':
      return 'Parquet'
  }
}

/** The disclosure of the download links dialog (docs/security.md R42). */
export const EXPORT_LINKS_WARNING =
  'Anyone with these commands can download this export and every file it lists until it expires, its links are revoked or you lose access to the scan. Treat them like a password.'

/** The question before "Revoke links". */
export const EXPORT_LINKS_REVOKE_TEXT = 'Every download link of this export stops working, including links you shared. You get new ones here.'

/** The hint of the download links dialog through the tunnel URL: the links always name the public URL. */
export function exportLinksTunnelText(publicUrl: string | null | undefined): string {
  return `These commands work only where ${publicUrl || 'the public URL'} and its file storage are reachable, not through the tunnel URL.`
}

export interface ExportCommandBlock {
  key: keyof ExportLinkCommands
  title: string
  /** The name of its copy button, unique in the dialog. */
  copyLabel: string
  code: string
}

/** The commands of the download links dialog in the order they are used: download, verify, query, and the CLI. */
export function exportCommandBlocks(links: Pick<ExportLinks, 'commands'>): ExportCommandBlock[] {
  const { commands } = links
  return [
    { key: 'wgetTables', title: 'Tables with wget', copyLabel: 'Copy wget command for the tables', code: commands.wgetTables },
    { key: 'verifyTables', title: 'Verify the tables', copyLabel: 'Copy verify command for the tables', code: commands.verifyTables },
    { key: 'wget', title: 'Tables and files with wget', copyLabel: 'Copy wget command', code: commands.wget },
    { key: 'aria2c', title: 'Tables and files with aria2c', copyLabel: 'Copy aria2c command', code: commands.aria2c },
    { key: 'verify', title: 'Verify the download', copyLabel: 'Copy verify command', code: commands.verify },
    { key: 'duckdb', title: 'Query with DuckDB', copyLabel: 'Copy DuckDB command', code: commands.duckdb },
    { key: 'cli', title: 'With the scantor CLI', copyLabel: 'Copy scantor command', code: commands.cli },
  ]
}

/** The share of seqs a running parquet export has covered, in whole percent; null without progress. */
export function exportProgressPercent(item: Pick<Export, 'state' | 'parquet'>): number | null {
  const progress = item.parquet?.progress
  if (item.state !== 'running' || !progress) return null
  if (progress.total <= 0) return 0
  return Math.min(100, Math.max(0, Math.floor((progress.done / progress.total) * 100)))
}

/** The tooltip of a parquet export's size: only its own objects count, the scan's files are linked. */
export function exportSizeTooltip(bytes: number): string {
  return `${formatCount(bytes)} bytes of tables and download lists; files are linked, not copied`
}

/** The description of "Delete export?". */
export function exportDeleteText(item: Pick<Export, 'format' | 'rows'>): string {
  if (item.format === 'parquet') {
    return (
      `The parquet export of ${formatCount(item.rows)} rows, its tables and its download lists are deleted, and its download links stop working. ` +
      "The scan's files and files already downloaded stay."
    )
  }
  return `The ${item.format.toUpperCase()} export of ${formatCount(item.rows)} rows and its file are deleted. Download links handed out earlier stop working.`
}

/** A presigned download is read again when it expires within this margin. */
export const EXPORT_DOWNLOAD_MARGIN_MS = 30_000

/** The export manifest's presigned URL while it stays valid for longer than the margin, else null (read it again). */
export function freshManifestUrl(item: Pick<Export, 'parquet'>, now: number = Date.now(), marginMs = EXPORT_DOWNLOAD_MARGIN_MS): string | null {
  const download = item.parquet?.manifest?.download
  return download && Date.parse(download.expiresAt) - now > marginMs ? download.url : null
}
