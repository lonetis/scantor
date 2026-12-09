// Unit tests of helpers/file-lock.ts, the one cross-process lock of the suite (node:test with Node's type stripping,
// dependency-free; part of `just lint`).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { HEARTBEAT_MS, acquireFileLock, createLockFile, keepLockFile, liveLockFile, lockToken, withFileLock } from '../helpers/file-lock.ts'

const helpers = join(dirname(fileURLToPath(import.meta.url)), '..', 'helpers')
const dir = mkdtempSync(join(tmpdir(), 'scantor-file-lock-'))
after(() => rmSync(dir, { recursive: true, force: true }))

let n = 0
const lockPath = () => join(dir, `lock-${++n}`, 'test.lock')
const options = (overrides = {}) => ({ name: 'test', waitMs: 5_000, staleMs: 10_000, pollMs: [5, 10], ...overrides })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A pid that no process has any more: a child that has exited. */
function deadPid() {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
  return Number(child.stdout)
}

/** Writes a lock file of another holder (pid), `ageMs` old. */
function foreignLock(file, { pid, ageMs = 0, token = 'foreign-token' }) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${token}\nworker 7, pid ${pid}, since 2026-01-01T00:00:00.000Z\n`)
  const at = new Date(Date.now() - ageMs)
  utimesSync(file, at, at)
}

test('one holder at a time, in turn', async () => {
  const file = lockPath()
  let inside = 0
  let most = 0
  const order = []
  await Promise.all(
    [1, 2, 3].map((i) =>
      withFileLock(file, options(), async () => {
        inside++
        most = Math.max(most, inside)
        order.push(i)
        await sleep(30)
        inside--
      }),
    ),
  )
  assert.equal(most, 1)
  assert.deepEqual([...order].sort(), [1, 2, 3])
  assert.equal(existsSync(file), false, 'the last release removes the file')
})

test('the file names its holder and a release removes it only while it holds the token', async () => {
  const file = lockPath()
  const release = await acquireFileLock(file, options())
  const [token, holder] = readFileSync(file, 'utf8').split('\n')
  assert.match(token, /^[0-9a-f-]{36}$/)
  assert.match(holder, new RegExp(`^worker \\d+, pid ${process.pid}, since `))
  // A holder that stalled lost the lock to another worker: its release leaves the successor's file alone.
  writeFileSync(file, `successor\nworker 9, pid ${process.pid}, since now\n`)
  await release()
  assert.equal(readFileSync(file, 'utf8').split('\n')[0], 'successor')
})

test('a live holder keeps its lock: the waiter times out naming it', async () => {
  const file = lockPath()
  foreignLock(file, { pid: process.ppid })
  await assert.rejects(acquireFileLock(file, options({ waitMs: 200 })), /the test lock .* is held for more than 0\.2 s: worker 7, pid \d+/)
  assert.equal(readFileSync(file, 'utf8').split('\n')[0], 'foreign-token')
})

test('a lock its live holder stopped refreshing is taken over after staleMs', async () => {
  const file = lockPath()
  foreignLock(file, { pid: process.ppid, ageMs: 5_000 })
  assert.equal(await liveLockFile(file, 10_000), true)
  const release = await acquireFileLock(file, options({ staleMs: 1_000 }))
  assert.notEqual(readFileSync(file, 'utf8').split('\n')[0], 'foreign-token')
  await release()
})

test('the lock of a holder whose process is gone is taken over at once', async () => {
  const file = lockPath()
  foreignLock(file, { pid: deadPid() })
  const startedAt = Date.now()
  const release = await acquireFileLock(file, options({ staleMs: 600_000 }))
  assert.ok(Date.now() - startedAt < 1_000)
  await release()
})

test('a lock file without a pid (an old or half-written one) goes stale only by its age', async () => {
  const file = lockPath()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '')
  assert.equal(await liveLockFile(file, 10_000), true)
  utimesSync(file, new Date(Date.now() - 20_000), new Date(Date.now() - 20_000))
  assert.equal(await liveLockFile(file, 10_000), false)
  assert.equal(existsSync(file), false)
})

test('a holder refreshes its lock file while it holds it', { timeout: 10_000 }, async () => {
  const file = lockPath()
  mkdirSync(dirname(file), { recursive: true })
  const token = lockToken()
  assert.equal(await createLockFile(file, token, { exclusive: true }), true)
  assert.equal(await createLockFile(file, lockToken(), { exclusive: true }), false, 'exclusive: the file exists')
  utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  const release = keepLockFile(file, token)
  await sleep(HEARTBEAT_MS + 500)
  assert.ok(Date.now() - statSync(file).mtimeMs < HEARTBEAT_MS + 500)
  await release()
  assert.equal(existsSync(file), false)
})

test('a process that exits while holding a lock removes it', () => {
  const file = lockPath()
  const script = `const { acquireFileLock } = await import(${JSON.stringify(join(helpers, 'file-lock.ts'))});
    await acquireFileLock(${JSON.stringify(file)}, { name: 'exit', waitMs: 1000, staleMs: 10000, pollMs: [5, 10] });
    process.exit(0)`
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(existsSync(file), false)
})

test('every cross-process lock of the helpers goes through file-lock.ts', () => {
  for (const name of readdirSync(helpers).filter((entry) => entry.endsWith('.ts') && entry !== 'file-lock.ts')) {
    const source = readFileSync(join(helpers, name), 'utf8')
    assert.doesNotMatch(source, /['"]wx['"]|EEXIST/, `${name} creates a lock file or directory exclusively: use helpers/file-lock.ts`)
    assert.doesNotMatch(source, /\butimes\(/, `${name} refreshes a lock itself: use helpers/file-lock.ts`)
    assert.doesNotMatch(source, /process\.kill\([^)]*,\s*0\)/, `${name} checks a lock holder itself: use helpers/file-lock.ts`)
  }
})
