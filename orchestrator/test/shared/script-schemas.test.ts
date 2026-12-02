import { describe, expect, it } from 'vitest'
import {
  createScriptBody,
  getScriptRunLogsQuery,
  listScriptsQuery,
  restartScriptRunBody,
  SCRIPT_RUN_MAX_SCANS,
  scriptParams,
  startScriptRunBody,
  uploadScriptQuery,
} from '../../shared/schemas/scripts'

// Request schemas of the script domain (docs/api.md, docs/scripts.md): strict, bounded, names like task names; the target
// space of creates and uploads, the space selectors of the list, qualified `{script}` refs and the secrets of a restart.

const SCAN = '5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f'
const GROUP = '7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a'

describe('script schemas', () => {
  it('accepts script names by the task name rules', () => {
    expect(createScriptBody.parse({ name: 'csp-stats', description: '  Counts CSP headers  ' })).toEqual({
      name: 'csp-stats',
      description: 'Counts CSP headers',
    })
    for (const name of ['upload', 'new', 'latest', 'Upper', '-x', SCAN, 'a'.repeat(65)]) expect(createScriptBody.safeParse({ name }).success, name).toBe(false)
    expect(createScriptBody.safeParse({ name: 'x', description: 'd'.repeat(1025) }).success).toBe(false)
    expect(createScriptBody.safeParse({ name: 'x', language: 'python' }).success).toBe(false)
    expect(listScriptsQuery.parse({ q: 'csp', limit: '10' })).toEqual({ q: 'csp', limit: 10 })
  })

  it('addresses a script by id, bare name or <group>/<name> (at most 129 characters)', () => {
    for (const script of [SCAN, 'csp', 'team-a/csp', `${'g'.repeat(64)}/${'n'.repeat(64)}`])
      expect(scriptParams.safeParse({ script }).success, script).toBe(true)
    expect(scriptParams.safeParse({ script: 'a'.repeat(130) }).success).toBe(false)
    expect(scriptParams.safeParse({ script: '' }).success).toBe(false)
  })

  it('takes the target space of a create or an upload as group (id or name; null = personal)', () => {
    expect(createScriptBody.parse({ name: 'csp', group: 'team-a' })).toEqual({ name: 'csp', group: 'team-a' })
    expect(createScriptBody.parse({ name: 'csp', group: GROUP })).toEqual({ name: 'csp', group: GROUP })
    expect(createScriptBody.parse({ name: 'csp', group: null })).toEqual({ name: 'csp', group: null })
    for (const group of ['Team A', 'upload', 'a'.repeat(65), 1]) expect(createScriptBody.safeParse({ name: 'csp', group }).success, String(group)).toBe(false)
    expect(uploadScriptQuery.parse({})).toEqual({ force: false })
    expect(uploadScriptQuery.parse({ force: 'true', group: 'team-a' })).toEqual({ force: true, group: 'team-a' })
    expect(uploadScriptQuery.safeParse({ group: 'Team A' }).success).toBe(false)
  })

  it('selects at most one space of the list: group, userId or mine', () => {
    expect(listScriptsQuery.parse({ group: 'team-a' })).toEqual({ group: 'team-a' })
    expect(listScriptsQuery.parse({ userId: SCAN })).toEqual({ userId: SCAN })
    expect(listScriptsQuery.parse({ mine: 'true' })).toEqual({ mine: true })
    expect(listScriptsQuery.parse({ mine: 'false', group: 'team-a' })).toEqual({ mine: false, group: 'team-a' })
    expect(listScriptsQuery.safeParse({ group: 'team-a', mine: 'true' }).success).toBe(false)
    expect(listScriptsQuery.safeParse({ group: 'team-a', userId: SCAN }).success).toBe(false)
    expect(listScriptsQuery.safeParse({ userId: 'nope' }).success).toBe(false)
  })

  it('bounds a new script run: scans, secrets and settings', () => {
    expect(startScriptRunBody.parse({ scans: [SCAN] })).toEqual({ scans: [SCAN], config: {} })
    const full = {
      scans: [SCAN],
      config: { minBytes: 1 },
      secrets: { API_TOKEN: 'secret', B: '' },
      settings: { timeoutMs: 60_000, resources: { cpus: 0.5, memoryMiB: 512 }, limit: 100 },
      confirm: true,
    }
    expect(startScriptRunBody.parse(full)).toEqual(full)
    const invalid: unknown[] = [
      { scans: [] },
      { scans: Array.from({ length: SCRIPT_RUN_MAX_SCANS + 1 }, () => SCAN) },
      { scans: ['nope'] },
      { scans: [SCAN], secrets: { api_token: 'x' } },
      { scans: [SCAN], secrets: { TOKEN: 'x'.repeat(8193) } },
      { scans: [SCAN], secrets: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`S${i}`, 'x'])) },
      { scans: [SCAN], settings: { timeoutMs: 999 } },
      { scans: [SCAN], settings: { resources: { memoryMiB: 255 } } },
      { scans: [SCAN], settings: { resources: { cpus: 0 } } },
      { scans: [SCAN], settings: { limit: 0 } },
      { scans: [SCAN], settings: { limit: null } },
      { scans: [SCAN], settings: { workers: 2 } },
      { scans: [SCAN], extra: true },
    ]
    for (const body of invalid) expect(startScriptRunBody.safeParse(body).success, JSON.stringify(body).slice(0, 80)).toBe(false)
  })

  it('lets a restart resume and clear the original limit', () => {
    expect(restartScriptRunBody.parse({})).toEqual({ resume: false })
    expect(restartScriptRunBody.parse({ resume: true, settings: { limit: null } })).toEqual({ resume: true, settings: { limit: null } })
    expect(restartScriptRunBody.safeParse({ resume: true, scans: [SCAN] }).success).toBe(false)
  })

  it('takes the secrets of a restart with the bounds of a start', () => {
    expect(restartScriptRunBody.parse({ secrets: { API_TOKEN: 'b' } })).toEqual({ resume: false, secrets: { API_TOKEN: 'b' } })
    expect(restartScriptRunBody.safeParse({ secrets: { api_token: 'b' } }).success).toBe(false)
    expect(restartScriptRunBody.safeParse({ secrets: { TOKEN: 'x'.repeat(8193) } }).success).toBe(false)
  })

  it('pages logs after a line, from the first retained line by default', () => {
    expect(getScriptRunLogsQuery.parse({})).toEqual({ limit: 200 })
    expect(getScriptRunLogsQuery.parse({ afterLine: '10', limit: '1000' })).toEqual({ afterLine: 10, limit: 1000 })
    expect(getScriptRunLogsQuery.safeParse({ limit: '1001' }).success).toBe(false)
    expect(getScriptRunLogsQuery.safeParse({ afterLine: '-1' }).success).toBe(false)
  })
})
