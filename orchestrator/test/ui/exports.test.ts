import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ExportLinks } from '../../shared/types/export-links'
import type { Export } from '../../shared/types/exports'
import { EXPORT_FORMATS } from '../../shared/utils/enums'
import {
  EXPORT_LINKS_REVOKE_TEXT,
  EXPORT_LINKS_WARNING,
  exportCommandBlocks,
  exportDeleteText,
  exportFormatLabel,
  exportLinksTunnelText,
  exportProgressPercent,
  exportSizeTooltip,
  freshManifestUrl,
} from '../../app/utils/exports'

// The exports tab, the export dialog and the download links dialog of a parquet export (docs/ui.md §5.13.6; FEATURES
// UI-RES-022 to UI-RES-024): format names, progress, the size and delete texts, the order and names of the copyable
// commands, and which controls the templates show for which format.

const NOW = Date.parse('2026-12-17T10:00:00.000Z')
const ID = '0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'
const BASE = `https://scantor.example.org/dl/${ID}/sdl_${'A'.repeat(48)}/`
const DIR = 'scantor-export-0f6c1a2b'

/** The parquet example of docs/api.md §2, in another state when given. */
function parquetExport(overrides: Partial<Export> = {}, summary: Partial<NonNullable<Export['parquet']>> = {}): Export {
  return {
    id: ID,
    userId: 'u1',
    groupId: null,
    group: null,
    ownerId: 'u1',
    scanId: '5e1f0000-0000-4000-8000-000000000000',
    format: 'parquet',
    filter: {},
    fields: null,
    afterSeq: null,
    state: 'ready',
    bytes: 48_213_977,
    rows: 1_000_000,
    error: null,
    jobId: 'j1',
    parquet: {
      parts: 41,
      untilSeq: 999_999,
      progress: { done: 1_000_000, total: 1_000_000 },
      tables: { analyses: { rows: 1_000_000, bytes: 40_123_456 }, files: { rows: 4_012_345, bytes: 6_123_456 } },
      files: { count: 4_012_345, bytes: 201_234_567_890, listed: 4_012_345, listedBytes: 201_234_567_890, unlisted: 0 },
      lists: { bytes: 1_967_065 },
      schemaSource: 'revision',
      columns: { config: 'typed', result: 'typed' },
      complete: true,
      manifest: {
        bytes: 81_234,
        sha256: 'a'.repeat(64),
        download: { url: 'https://s3.example.org/manifest?X-Amz-Signature=s', expiresAt: '2026-12-17T10:10:00.000Z' },
      },
      ...summary,
    },
    createdAt: '2026-12-17T09:00:00.000Z',
    finishedAt: '2026-12-17T09:40:00.000Z',
    updatedAt: '2026-12-17T09:40:00.000Z',
    expiresAt: '2026-12-24T09:00:00.000Z',
    ...overrides,
  } as Export
}

/** The commands of docs/api.md §6.3 for BASE and DIR. */
function links(): ExportLinks {
  return {
    exportId: ID,
    base: BASE,
    index: `${BASE}o/index.txt`,
    indexAria2: `${BASE}o/index.aria2`,
    manifest: { path: 'manifest.json', bytes: 81_234, sha256: 'a'.repeat(64) },
    sums: { path: 'SHA256SUMS', bytes: 6_120, sha256: 'b'.repeat(64) },
    expiresAt: '2026-12-24T09:00:00.000Z',
    cutDirs: 4,
    directory: DIR,
    filesOrigin: 'https://s3.example.org',
    parts: 41,
    files: { listed: 4_012_345, bytes: 201_234_567_890 },
    commands: {
      wgetTables: `(mkdir -p '${DIR}' && cd '${DIR}' && wget -nv -c -x -nH --cut-dirs=4 -B '${BASE}' -i '${BASE}o/index.txt')`,
      wget: `(mkdir -p '${DIR}' && cd '${DIR}' && wget -nv -c -x -nH --cut-dirs=4 -B '${BASE}' -i '${BASE}o/index.txt' || exit 1; …)`,
      aria2c: `(mkdir -p '${DIR}' && cd '${DIR}' && curl -fsSL '${BASE}o/index.aria2' | sed 's|^[^[:space:]]|${BASE}&|' | aria2c -i - -d . -c -j 8 …)`,
      cli: `scantor exports download ${ID} --files`,
      verify: `(cd '${DIR}' && sha256sum -c --quiet SHA256SUMS && cat lists/files-*.sha256 | sha256sum -c --quiet -)`,
      verifyTables: `(cd '${DIR}' && sha256sum -c --quiet SHA256SUMS)`,
      duckdb: `duckdb -c "SELECT status, count(*) AS analyses FROM '${DIR}/tables/analyses/*.parquet' GROUP BY ALL ORDER BY ALL"`,
    },
  }
}

describe('exportFormatLabel', () => {
  it('names every format', () => {
    expect(EXPORT_FORMATS.map(exportFormatLabel)).toEqual(['JSON Lines', 'CSV', 'Parquet'])
  })
})

describe('exportCommandBlocks', () => {
  it('lists the commands in the order they are used, each with a unique copy button', () => {
    const blocks = exportCommandBlocks(links())
    expect(blocks.map((block) => [block.key, block.title, block.copyLabel])).toEqual([
      ['wgetTables', 'Tables with wget', 'Copy wget command for the tables'],
      ['verifyTables', 'Verify the tables', 'Copy verify command for the tables'],
      ['wget', 'Tables and files with wget', 'Copy wget command'],
      ['aria2c', 'Tables and files with aria2c', 'Copy aria2c command'],
      ['verify', 'Verify the download', 'Copy verify command'],
      ['duckdb', 'Query with DuckDB', 'Copy DuckDB command'],
      ['cli', 'With the scantor CLI', 'Copy scantor command'],
    ])
    expect(new Set(blocks.map((block) => block.copyLabel)).size).toBe(blocks.length)
    expect(new Set(blocks.map((block) => block.title)).size).toBe(blocks.length)
  })

  it('shows every command verbatim, the download commands with the export link', () => {
    const value = links()
    const blocks = exportCommandBlocks(value)
    expect(Object.fromEntries(blocks.map((block) => [block.key, block.code]))).toEqual(value.commands)
    for (const block of blocks.filter((entry) => ['wgetTables', 'wget', 'aria2c'].includes(entry.key))) expect(block.code).toContain(`/dl/${ID}/sdl_`)
    expect(blocks.find((block) => block.key === 'cli')!.code).not.toContain('sdl_')
  })
})

describe('the texts of the download links dialog', () => {
  it('warns that the commands are a secret', () => {
    expect(EXPORT_LINKS_WARNING).toBe(
      'Anyone with these commands can download this export and every file it lists until it expires, its links are revoked or you lose access to the scan. Treat them like a password.',
    )
    expect(EXPORT_LINKS_REVOKE_TEXT).toBe('Every download link of this export stops working, including links you shared. You get new ones here.')
  })

  it('names the public URL through the tunnel URL, or the public URL in words while it is unknown', () => {
    expect(exportLinksTunnelText('https://scantor.example.org')).toBe(
      'These commands work only where https://scantor.example.org and its file storage are reachable, not through the tunnel URL.',
    )
    expect(exportLinksTunnelText(null)).toBe('These commands work only where the public URL and its file storage are reachable, not through the tunnel URL.')
    expect(exportLinksTunnelText('')).toContain('where the public URL and')
  })
})

describe('exportProgressPercent', () => {
  it('shows the covered seqs of a running parquet export in whole percent', () => {
    expect(exportProgressPercent(parquetExport({ state: 'running' }, { progress: { done: 333, total: 1000 } }))).toBe(33)
    expect(exportProgressPercent(parquetExport({ state: 'running' }, { progress: { done: 999, total: 1000 } }))).toBe(99)
    expect(exportProgressPercent(parquetExport({ state: 'running' }, { progress: { done: 0, total: 1000 } }))).toBe(0)
    // A scan without analyses (untilSeq -1) has nothing to cover.
    expect(exportProgressPercent(parquetExport({ state: 'running' }, { untilSeq: -1, progress: { done: 0, total: 0 } }))).toBe(0)
    expect(exportProgressPercent(parquetExport({ state: 'running' }, { progress: { done: 1200, total: 1000 } }))).toBe(100)
  })

  it('shows nothing before the first start, once settled, and for JSON Lines or CSV', () => {
    expect(exportProgressPercent(parquetExport({ state: 'running' }, { progress: null }))).toBeNull()
    expect(exportProgressPercent(parquetExport({ state: 'queued' }, { progress: null }))).toBeNull()
    expect(exportProgressPercent(parquetExport())).toBeNull()
    expect(exportProgressPercent(parquetExport({ state: 'failed' }))).toBeNull()
    expect(exportProgressPercent({ state: 'running' })).toBeNull()
  })
})

describe('the texts of the exports tab', () => {
  it('says that the size of a parquet export counts its tables and lists, not the linked files', () => {
    expect(exportSizeTooltip(48_213_977)).toBe('48,213,977 bytes of tables and download lists; files are linked, not copied')
  })

  it('tells what deleting an export removes', () => {
    expect(exportDeleteText(parquetExport({ rows: 1234 }))).toBe(
      'The parquet export of 1,234 rows, its tables and its download lists are deleted, and its download links stop working. ' +
        "The scan's files and files already downloaded stay.",
    )
    expect(exportDeleteText({ format: 'csv', rows: 5 })).toBe(
      'The CSV export of 5 rows and its file are deleted. Download links handed out earlier stop working.',
    )
    expect(exportDeleteText({ format: 'jsonl', rows: 0 })).toMatch(/^The JSONL export of 0 rows and its file are deleted\./)
  })
})

describe('freshManifestUrl', () => {
  it('reads the export manifest link again when it expires within 30 s', () => {
    expect(freshManifestUrl(parquetExport(), NOW)).toBe('https://s3.example.org/manifest?X-Amz-Signature=s')
    expect(freshManifestUrl(parquetExport(), Date.parse('2026-12-17T10:09:29.000Z'))).not.toBeNull()
    expect(freshManifestUrl(parquetExport(), Date.parse('2026-12-17T10:09:30.000Z'))).toBeNull()
    expect(freshManifestUrl(parquetExport({ state: 'running' }, { manifest: null }), NOW)).toBeNull()
    expect(freshManifestUrl({ parquet: undefined }, NOW)).toBeNull()
  })
})

// A static check of the templates, as tunnel.test.ts and icon-buttons.test.ts do.
describe('export templates', () => {
  const APP = join(__dirname, '../../app')
  const source = (file: string) => readFileSync(join(APP, file), 'utf8')

  it('the export dialog offers parquet and leaves out the Fields of a parquet export', () => {
    const modal = source('components/ExportModal.vue')
    expect(modal).toContain("label: `${exportFormatLabel('parquet')} (tables and download lists)`")
    expect(modal).toContain("value: 'parquet'")
    expect(modal).toContain("const takesFields = computed(() => format.value !== 'parquet')")
    expect(modal).toMatch(/<UFormField\s+v-if="takesFields"\s+label="Fields"/)
    // submit() sends `fields` only when there are some, and a parquet export has none.
    expect(modal).toMatch(/const fields = computed\(\(\) =>\s+takesFields\.value\s+\?/)
    expect(modal).toContain('...(fields.value.length > 0 ? { fields: fields.value } : {})')
  })

  it('the exports tab shows Files and offers "Download links" for ready parquet exports and "Download" for the others', () => {
    const panel = source('components/ExportsPanel.vue')
    expect(panel).toContain("{ id: 'files', header: 'Files' }")
    // The listed files with their own size: `files.bytes` also counts the unlisted entries (forged or duplicate
    // FileRefs), which no download fetches.
    expect(panel).toMatch(/formatCount\(row\.original\.parquet\.files\.listed\)[^\n]*\n\s*<BytesText :bytes="row\.original\.parquet\.files\.listedBytes"/)
    expect(panel).not.toMatch(/parquet\??\.files\.bytes\b/)
    expect(panel).toMatch(/v-if="row\.original\.state === 'ready' && row\.original\.format === 'parquet'"\s+label="Download links"\s+icon="i-lucide-link"/)
    expect(panel).toContain(':aria-label="`Download links of ${describe(row.original)}`"')
    expect(panel).toMatch(/<UTooltip v-else-if="row\.original\.state === 'ready'"[^>]*>\s+<span>\s+<UButton\s+label="Download"/)
  })

  it('the download links dialog reads the links when it opens, warns, and names the tunnel hint', () => {
    const dialog = source('components/ExportLinksModal.vue')
    expect(dialog).toContain(':title="`Download links of parquet export ${shortId(item.id)}`"')
    expect(dialog).toContain(':description="EXPORT_LINKS_WARNING"')
    expect(dialog).toMatch(/<p v-if="isTunnel" data-testid="export-links-tunnel-hint"[^>]*>\{\{ exportLinksTunnelText\(publicUrl\) \}\}<\/p>/)
    expect(dialog).toContain(':copy-label="block.copyLabel"')
    for (const label of ['Download export manifest', 'Revoke links', 'Close']) expect(dialog).toContain(`label="${label}"`)
    expect(dialog).toContain("confirmLabel: 'Revoke links'")
    expect(dialog).toMatch(/watch\(\s*open,\s*\(value\) => \{[\s\S]*?load\(\)[\s\S]*?\{ immediate: true \},?\s*\)/)
    // Until the links arrive the summary stands in for their `files`, with the same meaning: the listed files and
    // their size, so the shown size does not change when they arrive.
    expect(dialog).toContain('links.value?.files ?? { listed: props.item.parquet?.files.listed ?? 0, bytes: props.item.parquet?.files.listedBytes ?? 0 }')
    expect(dialog).not.toMatch(/parquet\??\.files\.bytes\b/)
  })
})
