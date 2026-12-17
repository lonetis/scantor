import type { IsoDate } from './common'

// The export links of a ready parquet export (getExportLinks; docs/api.md §2, §9; docs/data-model.md §4.14.3). `base`
// and every command embedding it are a secret bound to the caller: anyone holding them can download the export and
// every file it lists until the export expires, its links are revoked or the caller loses access to its scan. Links
// always use SCANTOR_PUBLIC_URL, never the tunnel URL, and appear in no other representation.

/** One object of the export itself, by its path below the export (`SHA256SUMS`, `manifest.json`). */
export interface ExportObjectRef {
  path: string
  bytes: number
  /** hex */
  sha256: string
}

/** Copyable shell commands that embed `base` (single-quoted; base and directory hold only `[A-Za-z0-9:/._~-]`). */
export interface ExportLinkCommands {
  /** wget: the tables, the export manifest and the lists */
  wgetTables: string
  /** wget: the tables and every listed file, one line */
  wget: string
  /** aria2c: the tables and every listed file, parallel downloads */
  aria2c: string
  /** scantor exports download <exportId> --files (no secret) */
  cli: string
  /** sha256sum -c of SHA256SUMS and of the files' lists */
  verify: string
  /** sha256sum -c of SHA256SUMS alone: the tables, the export manifest and the lists (a download of wgetTables) */
  verifyTables: string
  /** a first DuckDB query of the analyses table */
  duckdb: string
}

export interface ExportLinks {
  exportId: string
  /** `<SCANTOR_PUBLIC_URL>/dl/<exportId>/sdl_…/`: secret, bound to the caller */
  base: string
  /** base + `o/index.txt` */
  index: string
  /** base + `o/index.aria2` */
  indexAria2: string
  manifest: ExportObjectRef
  /** SHA256SUMS: the trust anchor of every other object */
  sums: ExportObjectRef
  /** the export's expiresAt */
  expiresAt: IsoDate
  /** wget `--cut-dirs` for `dl/<exportId>/<token>/<seal>` */
  cutDirs: 4
  /** `scantor-export-<first 8 characters of exportId>` */
  directory: string
  /** origin of SCANTOR_S3_PUBLIC_URL, where the links redirect to (clients may pin it) */
  filesOrigin: string
  parts: number
  files: { listed: number; bytes: number }
  commands: ExportLinkCommands
}
