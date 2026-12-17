import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { ExportLinks } from '#shared/types/export-links'
import { ok, type ApiClient } from '../helpers/api-client'
import { extendExamplesCli, type SharedExamples } from '../helpers/e2e-examples-cli-fixtures'
import { listFiles, removeTree, tempDir } from '../helpers/e2e-examples-cli-tasks'
import { allAnalyses } from '../helpers/e2e-runtime'
import { childEnv, env } from '../helpers/env'
import { parseSha256List, readParquet, readyParquetExport } from '../helpers/parquet'
import { expect, test as base, type ScansFixture } from '../fixtures'

// The download commands of a parquet export (docs/guide/exports.md, docs/api.md §2 ExportLinks, §9): the `wgetTables`,
// `wget`, `aria2c` and `verify` commands of getExportLinks run verbatim, as a user pastes them into a shell, against a
// small scan of the `files` example, which the stack's part bounds (SCANTOR_EXPORT_PARQUET_PART_ROWS and _PART_FILES in
// tests/docker/stack.env) split into several parts. The tools trust the stack's CA through their own configuration, as
// a user would set them up (WGETRC with ca_certificate, HOME/.aria2/aria2.conf with ca-certificate, CURL_CA_BUNDLE),
// and inherit nothing else but PATH. Each test checks the downloaded tree against SHA256SUMS, whose hash comes from the
// API, and against the files the API lists, runs the commands again (which must download nothing), then deletes and
// truncates files and runs them once more (which must bring back exactly those).

const test = extendExamplesCli(base)

/** One analysis per item, each with six files (`copies: 1`): several parts with the stack's part bounds. */
const ITEMS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon']
const FILES_PER_ANALYSIS = 6
/** The file names of the `files` example are their own safe names. */
const SAFE_NAME = /^[A-Za-z0-9._-]{1,128}$/

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

/** A listed file of the export: its size and SHA-256 as the API lists them. */
interface ListedFile {
  size: number
  sha256: string
}

interface ShellRun {
  exitCode: number
  stdout: string
  stderr: string
}

/** The output of a run for a failure message, with the link tokens masked. */
function describeShell(run: ShellRun): string {
  const mask = (text: string) => text.slice(-6000).replace(/sdl_[A-Za-z0-9_-]+/g, 'sdl_***')
  return `exit ${run.exitCode}\n--- stdout ---\n${mask(run.stdout)}\n--- stderr ---\n${mask(run.stderr)}`
}

/** Runs a command line with `sh -c`, as a user's shell would. */
function sh(command: string, cwd: string, shellEnv: Record<string, string>): Promise<ShellRun> {
  return new Promise((resolve) => {
    execFile('sh', ['-c', command], { cwd, env: shellEnv, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ exitCode, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

/**
 * The environment of the commands: the stack's CA in the configuration files of wget and aria2c and in curl's
 * CURL_CA_BUNDLE, a HOME of their own, and PATH.
 */
async function commandEnv(root: string): Promise<Record<string, string>> {
  const home = join(root, 'home')
  await mkdir(join(home, '.aria2'), { recursive: true })
  await writeFile(join(home, '.aria2', 'aria2.conf'), `ca-certificate=${env.caCertFile}\n`)
  const wgetrc = join(root, 'wgetrc')
  await writeFile(wgetrc, `ca_certificate = ${env.caCertFile}\n`)
  return childEnv({ HOME: home, WGETRC: wgetrc, CURL_CA_BUNDLE: env.caCertFile }, { inherit: false })
}

/** The files below `dir` by relative path, with what changes whenever a file is written: size, inode and ctime. */
async function snapshot(dir: string, except: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const path of await listFiles(dir)) {
    const name = relative(dir, path)
    if (except.includes(name)) continue
    const info = await stat(path, { bigint: true })
    out[name] = `${info.size}:${info.ino}:${info.ctimeNs}`
  }
  return out
}

/**
 * Expects `dir` to hold exactly a download of the export: SHA256SUMS with the hash getExportLinks returned, every object
 * it lists with its hash, every listed file at `files/<seq>/<fileId>/<safeName>` with its size and SHA-256, and besides
 * them only `extra` (wget keeps its remote input list, index.txt). The files tables name the same files at those paths.
 */
async function expectDownloadedExport(dir: string, links: ExportLinks, listed: Map<string, ListedFile>, extra: string[]): Promise<void> {
  const sumsFile = await readFile(join(dir, 'SHA256SUMS'))
  expect(sha256(sumsFile), 'SHA256SUMS has the hash of getExportLinks').toBe(links.sums.sha256)
  const sums = parseSha256List(sumsFile.toString('utf8'))
  expect(sums.get('manifest.json')).toBe(links.manifest.sha256)
  for (const [path, sum] of sums) expect(sha256(await readFile(join(dir, path))), path).toBe(sum)
  for (const [path, file] of listed) {
    const content = await readFile(join(dir, path))
    expect([content.length, sha256(content)], path).toEqual([file.size, file.sha256])
  }
  const present = (await listFiles(dir)).map((path) => relative(dir, path)).sort()
  expect(present).toEqual(['SHA256SUMS', ...sums.keys(), ...listed.keys(), ...extra].sort())

  const tables = [...sums.keys()].filter((path) => path.startsWith('tables/files/'))
  expect(tables.length, 'one files table per part').toBe(links.parts)
  const rows = []
  for (const path of tables) rows.push(...(await readParquet(await readFile(join(dir, path)), { columns: ['path', 'size', 'sha256'] })))
  expect(rows.map((row) => `${String(row.path)} ${String(row.size)} ${String(row.sha256)}`).sort()).toEqual(
    [...listed].map(([path, file]) => `${path} ${file.size} ${file.sha256}`).sort(),
  )
}

/**
 * Runs one tool's download command of a fresh parquet export of a `files` scan three times (a first download, a run
 * that must download nothing, a run that repairs deleted and truncated files), with the verify command after each;
 * for wget, the tables-only command first downloads the tables alone into a directory of their own.
 */
async function downloadWith(tool: 'wget' | 'aria2c', fixtures: { api: ApiClient; scans: ScansFixture; shared: SharedExamples }): Promise<void> {
  const { api, scans, shared } = fixtures
  const files = await shared.example('files')
  const scan = await scans.start({ revision: files.revision.ref, scanConfig: { items: ITEMS }, taskConfig: { copies: 1 } })
  await scans.wait(scan.id, { timeoutMs: 300_000 })
  expect(await scans.counts(scan.id)).toEqual({ succeeded: ITEMS.length })

  // The listed files as the API lists them: every file of every analysis.
  const listed = new Map<string, ListedFile>()
  for (const analysis of await allAnalyses(api, scan.id)) {
    for (const file of analysis.files) {
      expect(file.name).toMatch(SAFE_NAME)
      listed.set(`files/${analysis.seq}/${file.id}/${file.name}`, { size: file.size, sha256: file.sha256 })
    }
  }
  expect(listed.size).toBe(ITEMS.length * FILES_PER_ANALYSIS)

  const exported = await readyParquetExport(api, scan.id)
  const links = ok(await api.call<ExportLinks>('getExportLinks', { path: { exportId: exported.id } }), 'getExportLinks')
  expect(links.parts, 'the part bounds of the stack split the export').toBeGreaterThan(1)
  expect(links.files.listed).toBe(listed.size)
  expect(links.commands[tool]).toContain(links.base)

  const root = await tempDir(`parquet-${tool}`)
  try {
    const shellEnv = await commandEnv(root)
    const cwd = join(root, 'work')
    await mkdir(cwd)
    const dir = join(cwd, links.directory)
    // wget saves its remote input list, index.txt, into the tree; aria2c reads index.aria2 from curl.
    const extra = tool === 'wget' ? ['index.txt'] : []
    const run = async (command: string, what: string) => {
      const result = await sh(command, cwd, shellEnv)
      expect(result.exitCode, `${what}: ${describeShell(result)}`).toBe(0)
      return result
    }

    if (tool === 'wget') {
      // The tables alone (wgetTables, the dialog's "Tables with wget") in a directory of their own: the objects of
      // SHA256SUMS and wget's index list, no file, and verifyTables ("Verify the tables") checks them with SHA256SUMS
      // alone (the verify command checks the listed files too, docs/guide/exports.md).
      const tablesCwd = join(root, 'tables')
      await mkdir(tablesCwd)
      const tables = await sh(links.commands.wgetTables, tablesCwd, shellEnv)
      expect(tables.exitCode, `the wgetTables command: ${describeShell(tables)}`).toBe(0)
      const tablesDir = join(tablesCwd, links.directory)
      const sumsFile = await readFile(join(tablesDir, 'SHA256SUMS'))
      expect(sha256(sumsFile), 'SHA256SUMS has the hash of getExportLinks').toBe(links.sums.sha256)
      const sums = parseSha256List(sumsFile.toString('utf8'))
      const present = (await listFiles(tablesDir)).map((path) => relative(tablesDir, path)).sort()
      expect(present, 'the tables, the export manifest and the lists, no file').toEqual(['SHA256SUMS', 'index.txt', ...sums.keys()].sort())
      expect(links.commands.verifyTables).toBe(`(cd '${links.directory}' && sha256sum -c --quiet SHA256SUMS)`)
      const check = await sh(links.commands.verifyTables, tablesCwd, shellEnv)
      expect(check.exitCode, `the verifyTables command: ${describeShell(check)}`).toBe(0)
    }

    // The first run downloads the tables and every listed file, and the verification passes.
    await run(links.commands[tool], `the ${tool} command`)
    await run(links.commands.verify, 'the verify command')
    await expectDownloadedExport(dir, links, listed, extra)

    // A second run downloads nothing: no file is written again (wget's own input list aside, which it reads again).
    const before = await snapshot(dir, extra)
    const index = tool === 'wget' ? await readFile(join(dir, 'index.txt')) : null
    await run(links.commands[tool], `the ${tool} command again`)
    expect(await snapshot(dir, extra), 'the second run wrote no file').toEqual(before)
    if (index) expect(await readFile(join(dir, 'index.txt'))).toEqual(index)

    // A deleted file, a deleted table part and a truncated file fail the verification; the next run brings back exactly
    // those, and the verification passes again.
    const [deleted, truncated] = [...listed.keys()]
    const part = [...parseSha256List(await readFile(join(dir, 'SHA256SUMS'), 'utf8')).keys()].find((path) => path.startsWith('tables/analyses/'))!
    await rm(join(dir, deleted!))
    await rm(join(dir, part))
    await truncate(join(dir, truncated!), Math.floor(listed.get(truncated!)!.size / 2))
    const damaged = await sh(links.commands.verify, cwd, shellEnv)
    expect(damaged.exitCode, `the verify command of a damaged download: ${describeShell(damaged)}`).not.toBe(0)
    await run(links.commands[tool], `the ${tool} command after the damage`)
    await run(links.commands.verify, 'the verify command after the repair')
    await expectDownloadedExport(dir, links, listed, extra)
    const after = await snapshot(dir, extra)
    for (const [path, identity] of Object.entries(before)) {
      if (path !== deleted && path !== truncated && path !== part) expect(after[path], `${path} was not written again`).toBe(identity)
    }
  } finally {
    await removeTree(root)
  }
}

test.describe('the download commands of a parquet export', () => {
  test(
    'the wgetTables command downloads the tables alone; the wget and verify commands run verbatim download the tables and every listed file, and a second run downloads nothing',
    { tag: ['@RES-026'] },
    async ({ api, scans, shared }) => {
      await downloadWith('wget', { api, scans, shared })
    },
  )

  test(
    'the aria2c and verify commands run verbatim download the tables and every listed file, and a second run downloads nothing',
    { tag: ['@RES-026'] },
    async ({ api, scans, shared }) => {
      await downloadWith('aria2c', { api, scans, shared })
    },
  )
})
