import { describe, expect, it } from 'vitest'
import { EXPORT_FILE_SEAL_PATTERN, EXPORT_LINK_TOKEN_PATTERN, exportFilePath, parseExportListLine } from '#shared/utils/export-paths'
import { exportLinkBase, fileSeal, mintExportLinkToken, parseExportLinkToken, verifyFileSeal } from '../../server/utils/export-links'
import { createKeyring } from '../../server/utils/keys'
import { readRepoFile } from '../helpers/repo'

// Export link tokens and file seals (docs/data-model.md §4.14.3, security.md DL-8, DL-10): pinned to Go internal/keys by
// tests/corpora/keys-vectors.json, bound to export, user and epoch (tokens) or to export, seq, execution, file and safe
// name (seals), and refused when tampered, truncated, extended or not canonically encoded. A token minted with admin
// power has the same grammar and a MAC of its own domain, so a plain token can never claim admin power.

interface Vectors {
  exportLinkToken: { secret: string; exportId: string; userId: string; epoch: number; adminPower: boolean; value: string }[]
  exportFileSeal: { secret: string; exportId: string; seq: number; executionId: string; fileId: string; safeName: string; value: string }[]
}

const vectors = JSON.parse(readRepoFile('tests/corpora/keys-vectors.json')) as Vectors

const keys = createKeyring('export link test secret')
const EXPORT = '0f6c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b'
const OTHER_EXPORT = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const USER = '0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11'
const EXECUTION = '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
const FILE = 'e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a'
const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/** Every string that differs from `value` in exactly one character at `from` or later. */
function oneCharacterChanges(value: string, from = 0): string[] {
  const changed: string[] = []
  for (let index = from; index < value.length; index++) {
    const replacement = value[index] === 'A' ? 'B' : 'A'
    changed.push(`${value.slice(0, index)}${replacement}${value.slice(index + 1)}`)
  }
  return changed
}

describe('export links against tests/corpora/keys-vectors.json', () => {
  it('mints and parses every link token vector, plain and with admin power', () => {
    expect(vectors.exportLinkToken.filter((vector) => !vector.adminPower).length).toBeGreaterThan(0)
    expect(vectors.exportLinkToken.filter((vector) => vector.adminPower).length).toBeGreaterThan(0)
    for (const vector of vectors.exportLinkToken) {
      const vectorKeys = createKeyring(vector.secret)
      expect(mintExportLinkToken(vector.exportId, vector.userId, vector.epoch, vectorKeys, { adminPower: vector.adminPower })).toBe(vector.value)
      expect(parseExportLinkToken(vector.exportId, vector.value, vectorKeys)).toEqual({
        userId: vector.userId,
        epoch: vector.epoch,
        adminPower: vector.adminPower,
      })
    }
  })

  it('mints and verifies every file seal vector', () => {
    expect(vectors.exportFileSeal.length).toBeGreaterThan(0)
    for (const vector of vectors.exportFileSeal) {
      const vectorKeys = createKeyring(vector.secret)
      expect(fileSeal(vector.exportId, vector.seq, vector.executionId, vector.fileId, vector.safeName, vectorKeys)).toBe(vector.value)
      expect(verifyFileSeal(vector.exportId, vector.value, vector.seq, vector.fileId, vector.safeName, vectorKeys)).toEqual({ executionId: vector.executionId })
    }
  })
})

describe('link tokens', () => {
  const token = mintExportLinkToken(EXPORT, USER, 3, keys)

  it('has the token grammar and carries its user and epoch', () => {
    expect(token).toMatch(EXPORT_LINK_TOKEN_PATTERN)
    expect(token).toHaveLength(52)
    expect(parseExportLinkToken(EXPORT, token, keys)).toEqual({ userId: USER, epoch: 3, adminPower: false })
    // deterministic: getExportLinks mints the same link on every call until the epoch changes
    expect(mintExportLinkToken(EXPORT, USER, 3, keys)).toBe(token)
    expect(mintExportLinkToken(EXPORT, USER, 4, keys)).not.toBe(token)
    expect(parseExportLinkToken(EXPORT, mintExportLinkToken(EXPORT, USER, 0xffff_ffff, keys), keys)).toEqual({
      userId: USER,
      epoch: 0xffff_ffff,
      adminPower: false,
    })
  })

  it('records admin power in the MAC alone, so a plain token cannot claim it', () => {
    const admin = mintExportLinkToken(EXPORT, USER, 3, keys, { adminPower: true })
    expect(admin).toMatch(EXPORT_LINK_TOKEN_PATTERN)
    expect(admin).not.toBe(token)
    // the same user and epoch in clear; only the MAC differs
    expect(admin.slice(0, 'sdl_'.length + 26)).toBe(token.slice(0, 'sdl_'.length + 26))
    expect(parseExportLinkToken(EXPORT, admin, keys)).toEqual({ userId: USER, epoch: 3, adminPower: true })
    expect(mintExportLinkToken(EXPORT, USER, 3, keys, { adminPower: false })).toBe(token)
    expect(parseExportLinkToken(OTHER_EXPORT, admin, keys)).toBeNull()
    for (const changed of oneCharacterChanges(admin, 'sdl_'.length)) expect(parseExportLinkToken(EXPORT, changed, keys), changed).toBeNull()
  })

  it('binds the export and the secret', () => {
    expect(parseExportLinkToken(OTHER_EXPORT, token, keys)).toBeNull()
    expect(parseExportLinkToken(EXPORT, token, createKeyring('another secret'))).toBeNull()
  })

  it('refuses every one-character change, including of the user and the epoch', () => {
    for (const changed of oneCharacterChanges(token, 'sdl_'.length)) expect(parseExportLinkToken(EXPORT, changed, keys), changed).toBeNull()
  })

  it('refuses malformed tokens and export ids without computing anything', () => {
    for (const malformed of [
      '',
      token.slice(0, -1),
      `${token}A`,
      `sdl-${token.slice(4)}`,
      `SDL_${token.slice(4)}`,
      `${token.slice(0, -1)}=`,
      `${token.slice(0, -1)}+`,
      ` ${token}`,
      `${token}\n`,
    ]) {
      expect(parseExportLinkToken(EXPORT, malformed, keys), JSON.stringify(malformed)).toBeNull()
    }
    expect(parseExportLinkToken(EXPORT.toUpperCase(), token, keys)).toBeNull()
    expect(parseExportLinkToken('-'.repeat(36), token, keys)).toBeNull()
  })

  it('mints only for lowercase uuids and 32-bit epochs', () => {
    expect(() => mintExportLinkToken(EXPORT.toUpperCase(), USER, 0, keys)).toThrow(/export id/)
    expect(() => mintExportLinkToken(EXPORT, 'not-a-user', 0, keys)).toThrow(/user id/)
    for (const epoch of [-1, 1.5, 2 ** 32, Number.NaN]) expect(() => mintExportLinkToken(EXPORT, USER, epoch, keys)).toThrow(/epoch/)
  })
})

describe('file seals', () => {
  const seal = fileSeal(EXPORT, 12, EXECUTION, FILE, 'report.json', keys)

  it('carries the execution id in clear and verifies only for its export and file', () => {
    expect(seal).toMatch(EXPORT_FILE_SEAL_PATTERN)
    expect(seal.slice(0, 22)).toBe(Buffer.from(EXECUTION.replaceAll('-', ''), 'hex').toString('base64url'))
    expect(verifyFileSeal(EXPORT, seal, 12, FILE, 'report.json', keys)).toEqual({ executionId: EXECUTION })
    expect(verifyFileSeal(OTHER_EXPORT, seal, 12, FILE, 'report.json', keys)).toBeNull()
    expect(verifyFileSeal(EXPORT, seal, 13, FILE, 'report.json', keys)).toBeNull()
    expect(verifyFileSeal(EXPORT, seal, 12, 'b2f1c0d9-8e7a-4b6c-9d5e-4f3a2b1c0d9e', 'report.json', keys)).toBeNull()
    expect(verifyFileSeal(EXPORT, seal, 12, FILE, 'report.jsom', keys)).toBeNull()
    expect(verifyFileSeal(EXPORT, seal, 12, FILE, 'report.json', createKeyring('another secret'))).toBeNull()
  })

  it('does not depend on the user or the epoch, so download lists stay static', () => {
    expect(fileSeal(EXPORT, 12, EXECUTION, FILE, 'report.json', keys)).toBe(seal)
  })

  it('binds the execution id: another one in the first half does not verify', () => {
    const otherExecution = Buffer.from('ffffffffffffffffffffffffffffffff', 'hex').toString('base64url')
    expect(verifyFileSeal(EXPORT, `${otherExecution}${seal.slice(22)}`, 12, FILE, 'report.json', keys)).toBeNull()
    for (const changed of oneCharacterChanges(seal)) expect(verifyFileSeal(EXPORT, changed, 12, FILE, 'report.json', keys), changed).toBeNull()
  })

  it('accepts only the canonical encoding', () => {
    // The 22nd character of each half carries 2 bits of data and 4 zero bits: setting one of those bits keeps the
    // decoded bytes but changes the string.
    const nonCanonical = (half: string) => {
      const last = BASE64URL.indexOf(half[21]!)
      return `${half.slice(0, 21)}${BASE64URL[last ^ 1]}`
    }
    expect(Buffer.from(nonCanonical(seal.slice(0, 22)), 'base64url')).toEqual(Buffer.from(seal.slice(0, 22), 'base64url'))
    expect(verifyFileSeal(EXPORT, `${nonCanonical(seal.slice(0, 22))}${seal.slice(22)}`, 12, FILE, 'report.json', keys)).toBeNull()
    expect(verifyFileSeal(EXPORT, `${seal.slice(0, 22)}${nonCanonical(seal.slice(22))}`, 12, FILE, 'report.json', keys)).toBeNull()
  })

  it('refuses malformed seals and inputs a listed file cannot have', () => {
    for (const malformed of ['', 'o', seal.slice(1), `${seal}A`, `${seal.slice(0, -1)}+`, `${seal.slice(0, -1)}=`]) {
      expect(verifyFileSeal(EXPORT, malformed, 12, FILE, 'report.json', keys), malformed).toBeNull()
    }
    expect(verifyFileSeal(EXPORT, seal, -1, FILE, 'report.json', keys)).toBeNull()
    expect(verifyFileSeal(EXPORT, seal, 12, FILE, '..', keys)).toBeNull()
    expect(() => fileSeal(EXPORT, 12, EXECUTION.toUpperCase(), FILE, 'report.json', keys)).toThrow(/execution id/)
    expect(() => fileSeal(EXPORT, 12, EXECUTION, '0b6f6f0e-3c0e-1a6e-9f0e-5d1f8b0a7c11', 'report.json', keys)).toThrow(/file id/)
    expect(() => fileSeal(EXPORT, 1.5, EXECUTION, FILE, 'report.json', keys)).toThrow(/seq/)
    expect(() => fileSeal(EXPORT, Number.MAX_SAFE_INTEGER + 1, EXECUTION, FILE, 'report.json', keys)).toThrow(/seq/)
    for (const name of ['', '.', '..', 'a b', 'a/b', 'ü', 'x'.repeat(129)])
      expect(() => fileSeal(EXPORT, 12, EXECUTION, FILE, name, keys), name).toThrow(/name/)
  })

  it('makes list lines of the fixed alphabet that the list grammar accepts', () => {
    for (const [seq, name] of [
      [0, 'a'],
      [Number.MAX_SAFE_INTEGER, '...'],
      [12, 'x'.repeat(128)],
    ] as const) {
      const line = `${fileSeal(EXPORT, seq, EXECUTION, FILE, name, keys)}/${exportFilePath(seq, FILE, name)}`
      expect(line).toMatch(/^[A-Za-z0-9._/-]+$/)
      expect(parseExportListLine(line)).toEqual({ seal: line.slice(0, 44), path: line.slice(45) })
    }
  })
})

describe('exportLinkBase', () => {
  it('joins the public URL, the export and the token with a trailing slash', () => {
    const token = mintExportLinkToken(EXPORT, USER, 0, keys)
    expect(exportLinkBase('https://scantor.example.com', EXPORT, token)).toBe(`https://scantor.example.com/dl/${EXPORT}/${token}/`)
    expect(exportLinkBase('http://localhost:3000/', EXPORT, token)).toBe(`http://localhost:3000/dl/${EXPORT}/${token}/`)
  })
})
