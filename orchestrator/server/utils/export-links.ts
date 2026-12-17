import { timingSafeEqual } from 'node:crypto'
import { EXPORT_FILE_SEAL_PATTERN, EXPORT_LINK_TOKEN_PATTERN, isExportFileId, LOWERCASE_UUID_PATTERN } from '#shared/utils/export-paths'
import { hmacSha256, type Keyring, useKeys } from './keys'

// Export links and file seals (docs/architecture.md §9, docs/data-model.md §4.14.3, security.md DL-8, DL-10), both
// MACed with K = key("export-link"); Go internal/keys implements them for tests/corpora/keys-vectors.json.
//
//   link token  "sdl_" + base64url(userId (16 bytes) ‖ epoch (uint32 BE) ‖ mac16)       (4 + 48 characters)
//               mac16 = HMAC-SHA256(K, "export-link/v1\n" exportId "\n" userId "\n" epoch)[0:16]
//               a token minted with admin power (docs/auth.md §5.6) MACs "export-link-admin/v1\n" … instead
//   file seal   base64url(executionId (16 bytes)) + base64url(mac16)                  (22 + 22 characters)
//               mac16 = HMAC-SHA256(K, "export-file/v1\n" exportId "\n" seq "\n" executionId "\n" fileId
//                                      "\n" safeName)[0:16]
//
// Ids are lowercase uuids with dashes and `seq` is canonical decimal. A token carries its user and epoch, so /dl
// verifies every MAC before it reads anything; seals depend on neither, so download lists stay static. Whether the
// minting principal had admin power is bound by the MAC's domain alone (the token grammar is the same): /dl grants a
// link admin access only when it was minted with admin power, so an admin's editor key mints plain links like
// loadOwned treats it. Tokens are
// minted per request (getExportLinks) and never stored; the 128-bit MACs admit only online guessing, which /dl rate
// limits. Derived values are secrets: never log a token.

export const EXPORT_LINK_TOKEN_PREFIX = 'sdl_'
const MAC_BYTES = 16
const MAX_EPOCH = 0xffff_ffff

type MacKeys = Pick<Keyring, 'derive'>

function uuidBytes(id: string, what: string): Buffer {
  if (!LOWERCASE_UUID_PATTERN.test(id)) throw new Error(`${what} is not a lowercase uuid`)
  return Buffer.from(id.replaceAll('-', ''), 'hex')
}

function uuidOf(bytes: Buffer): string {
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function linkMac(keys: MacKeys, exportId: string, userId: string, epoch: number, adminPower: boolean): Buffer {
  const domain = adminPower ? 'export-link-admin/v1' : 'export-link/v1'
  return hmacSha256(keys.derive('export-link'), `${domain}\n${exportId}\n${userId}\n${epoch}`).subarray(0, MAC_BYTES)
}

function fileMac(keys: MacKeys, exportId: string, seq: number, executionId: string, fileId: string, safeName: string): Buffer {
  return hmacSha256(keys.derive('export-link'), `export-file/v1\n${exportId}\n${seq}\n${executionId}\n${fileId}\n${safeName}`).subarray(0, MAC_BYTES)
}

function equalStrings(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** What a verified link token names. */
export interface ExportLinkHolder {
  userId: string
  epoch: number
  /** minted by a principal with admin power (a session or `default` API key of an admin, not an editor key) */
  adminPower: boolean
}

/**
 * The link token of `userId` for one export and link epoch (deterministic). `adminPower` is the minting principal's
 * effective admin power (`principal.isAdmin`); only such a token reaches exports outside the user's spaces at /dl.
 */
export function mintExportLinkToken(
  exportId: string,
  userId: string,
  epoch: number,
  keys: MacKeys = useKeys(),
  options: { adminPower?: boolean } = {},
): string {
  uuidBytes(exportId, 'the export id')
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > MAX_EPOCH) throw new Error(`invalid export link epoch ${epoch}`)
  const payload = Buffer.alloc(16 + 4 + MAC_BYTES)
  uuidBytes(userId, 'the user id').copy(payload, 0)
  payload.writeUInt32BE(epoch, 16)
  linkMac(keys, exportId, userId, epoch, options.adminPower === true).copy(payload, 20)
  return `${EXPORT_LINK_TOKEN_PREFIX}${payload.toString('base64url')}`
}

/**
 * The user, epoch and admin power of a link token of `exportId`, or null when the token is malformed or its MAC
 * verifies in neither domain. Both MACs are always computed and compared in constant time.
 */
export function parseExportLinkToken(exportId: string, token: string, keys: MacKeys = useKeys()): ExportLinkHolder | null {
  if (!LOWERCASE_UUID_PATTERN.test(exportId) || !EXPORT_LINK_TOKEN_PATTERN.test(token)) return null
  // 48 base64url characters are exactly 36 bytes: every token has one decoding.
  const payload = Buffer.from(token.slice(EXPORT_LINK_TOKEN_PREFIX.length), 'base64url')
  const userId = uuidOf(payload.subarray(0, 16))
  const epoch = payload.readUInt32BE(16)
  const mac = payload.subarray(20)
  const plain = timingSafeEqual(mac, linkMac(keys, exportId, userId, epoch, false))
  const admin = timingSafeEqual(mac, linkMac(keys, exportId, userId, epoch, true))
  return plain || admin ? { userId, epoch, adminPower: admin } : null
}

/**
 * The seal of one listed file of an export (minted only by the export job): its execution id in clear, so /dl builds
 * the file's S3 key from MACed data alone. Throws for anything a listed file cannot have.
 */
export function fileSeal(exportId: string, seq: number, executionId: string, fileId: string, safeName: string, keys: MacKeys = useKeys()): string {
  uuidBytes(exportId, 'the export id')
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error(`invalid seq ${seq}`)
  if (!isExportFileId(fileId)) throw new Error('the file id is not a lowercase uuid v4')
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(safeName) || safeName === '.' || safeName === '..') throw new Error('invalid safe file name')
  const execution = uuidBytes(executionId, 'the execution id')
  return `${execution.toString('base64url')}${fileMac(keys, exportId, seq, executionId, fileId, safeName).toString('base64url')}`
}

/**
 * The execution id a file seal carries, or null when the seal is malformed or does not verify for this export and
 * file. Only the canonical encoding verifies (the expected seal is recomputed and compared in constant time).
 */
export function verifyFileSeal(
  exportId: string,
  seal: string,
  seq: number,
  fileId: string,
  safeName: string,
  keys: MacKeys = useKeys(),
): { executionId: string } | null {
  if (!EXPORT_FILE_SEAL_PATTERN.test(seal)) return null
  const executionId = uuidOf(Buffer.from(seal.slice(0, 22), 'base64url'))
  let expected: string
  try {
    expected = fileSeal(exportId, seq, executionId, fileId, safeName, keys)
  } catch {
    return null
  }
  return equalStrings(seal, expected) ? { executionId } : null
}

/** `<publicUrl>/dl/<exportId>/<token>/`, the secret base URL every object and file path of the export is relative to. */
export function exportLinkBase(publicUrl: string, exportId: string, token: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/dl/${exportId}/${token}/`
}
