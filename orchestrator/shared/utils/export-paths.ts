// The path grammar of parquet exports and their export links (docs/data-model.md §4.14.3, docs/api.md §9), the
// TypeScript twin of Go internal/exporttables/paths.go; tests/corpora/export-paths.json pins both. An export link is
//
//   <SCANTOR_PUBLIC_URL>/dl/<exportId>/<linkToken>/<seal>/<path>
//
// with the seal `o` for an object of the export itself (EXPORT_OBJECT_PATH) or a 44-character file seal for one file
// of a scan (EXPORT_FILE_PATH). Download lists and index lists hold `<seal>/<path>` lines relative to the link, so every
// byte of such a line comes from a fixed alphabet and no line can carry a URL, an option or a dot segment.

/** Directories wget's `--cut-dirs` strips from a link (`dl/<exportId>/<linkToken>/<seal>`): the public URL has no path. */
export const EXPORT_LINK_CUT_DIRS = 4
/** `sdl_` + base64url of user id (16 bytes), link epoch (4 bytes) and MAC (16 bytes). */
export const EXPORT_LINK_TOKEN_PATTERN = /^sdl_[A-Za-z0-9_-]{48}$/
/** base64url of the execution id (16 bytes) and the file MAC (16 bytes). */
export const EXPORT_FILE_SEAL_PATTERN = /^[A-Za-z0-9_-]{44}$/
/** The seal of the export's own objects. */
export const EXPORT_OBJECT_SEAL = 'o'
/** The objects of a parquet export a link serves (`source.json` is internal and never served). */
export const EXPORT_OBJECT_PATH =
  /^(manifest\.json|SHA256SUMS|index\.(txt|aria2)|tables\/(analyses|files)\/part-\d{5}-[0-9a-f]{8}\.parquet|lists\/files-\d{5}-[0-9a-f]{8}\.(txt|aria2|sha256))$/
/** `files/<seq>/<fileId>/<safeName>`: the local path of a listed file (and the tail of its link). */
export const EXPORT_FILE_PATH = /^files\/(0|[1-9][0-9]{0,15})\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/([A-Za-z0-9._-]{1,128})$/
/** A lowercase uuid with dashes, the only form of an id inside a MAC or an S3 key of an export link. */
export const LOWERCASE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** The random id of one write of a part, in its object names. */
export const EXPORT_WRITE_ID_PATTERN = /^[0-9a-f]{8}$/

/**
 * Most parts of one parquet export: part numbers have five digits, and the export document lists every part (about
 * 1 KB each), so it stays far below MongoDB's 16 MiB.
 */
export const EXPORT_MAX_PARTS = 10_000
/** A part closes after the analysis at which its row lines reached this many bytes of input JSON (1 GiB). */
export const EXPORT_PART_MAX_INPUT_BYTES = 1024 ** 3

export interface ExportFilePath {
  seq: number
  fileId: string
  safeName: string
}

/** True for a lowercase uuid v4, the only file id a download list carries. */
export function isExportFileId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

/** The parts of `files/<seq>/<fileId>/<safeName>`, or null when the path breaks the grammar. */
export function parseExportFilePath(path: string): ExportFilePath | null {
  const match = EXPORT_FILE_PATH.exec(path)
  if (!match) return null
  const seq = Number(match[1])
  const leaf = match[3]!
  if (!Number.isSafeInteger(seq) || leaf === '.' || leaf === '..') return null
  return { seq, fileId: match[2]!, safeName: leaf }
}

/** True when `path` is the path of a listed file: the grammar, a leaf other than `.` and `..`, a seq below 2^53. */
export function isExportFilePath(path: string): boolean {
  return parseExportFilePath(path) !== null
}

/** `files/<seq>/<fileId>/<safeName>`; throws when the result would break the grammar. */
export function exportFilePath(seq: number, fileId: string, safeName: string): string {
  const path = `files/${seq}/${fileId}/${safeName}`
  if (!isExportFilePath(path)) throw new Error(`not a valid export file path: ${JSON.stringify(path)}`)
  return path
}

/** `part-00000-3f2a9c1e`: the name of part `n` written by the write `writeId`, shared by both tables and its lists. */
export function exportPartName(n: number, writeId: string): string {
  if (!Number.isSafeInteger(n) || n < 0 || n > 99_999) throw new Error(`invalid export part number ${n}`)
  if (!EXPORT_WRITE_ID_PATTERN.test(writeId)) throw new Error(`invalid export write id ${JSON.stringify(writeId)}`)
  return `part-${String(n).padStart(5, '0')}-${writeId}`
}

/**
 * One line of a download list or an index list, relative to an export link: `o/<object path>` or
 * `<fileSeal>/files/<seq>/<fileId>/<safeName>`. Null when the line breaks the grammar. The seal is not verified here.
 */
export function parseExportListLine(line: string): { seal: string; path: string } | null {
  const slash = line.indexOf('/')
  if (slash < 0) return null
  const seal = line.slice(0, slash)
  const path = line.slice(slash + 1)
  if (seal === EXPORT_OBJECT_SEAL) return EXPORT_OBJECT_PATH.test(path) ? { seal, path } : null
  return EXPORT_FILE_SEAL_PATTERN.test(seal) && isExportFilePath(path) ? { seal, path } : null
}
