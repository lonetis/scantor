#!/usr/bin/env node
// A fake `scantor exports write-parquet - --output-fd 3 --files-fd 4 --events ndjson` for the parquet export job tests
// (services/exports/parquet-job.ts). It reads the header and the row lines from stdin, writes deterministic bytes to
// fd 3 (analyses part) and fd 4 (files part), emits NDJSON events and a final ExportWriterResult, and appends what it
// saw (args, environment, header, rows) to $FAKE_WRITER_DIR/calls.ndjson. The mode comes from the file
// $FAKE_WRITER_DIR/mode.<part>, else $FAKE_WRITER_DIR/mode, else `ok`:
//   ok        both parts, then a result with the counts it read (exit 0)
//   miscount  like ok, but the result reports one analyses row less (exit 0)
//   drift     like ok, but part 1 and later report other columns than part 0 (exit 0)
//   exit2     a result with an input error after the header (exit 2), without reading the rows
//   exit3     a platform error after reading everything (exit 3)
//   kill      killed by SIGKILL after reading everything (like the kernel's OOM killer)
//   hang      the first bytes of both parts, then nothing until it is killed
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const dir = process.env.FAKE_WRITER_DIR
let seq = 0
const emit = (type, fields) =>
  process.stdout.write(`${JSON.stringify({ v: 1, seq: seq++, at: new Date().toISOString(), phase: 'platform', type, ...fields })}\n`)
const write = (socket, data) => new Promise((resolve) => socket.write(data, () => resolve()))
const close = (socket) => new Promise((resolve) => socket.end(resolve))

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]()
const header = JSON.parse((await lines.next()).value)
const modeFile = [join(dir, `mode.${header.part}`), join(dir, 'mode')].find((file) => existsSync(file))
const mode = modeFile ? readFileSync(modeFile, 'utf8').trim() : 'ok'
const record = (rows) => appendFileSync(join(dir, 'calls.ndjson'), `${JSON.stringify({ args: process.argv.slice(2), env: process.env, mode, header, rows })}\n`)

if (mode === 'exit2') {
  record(null)
  const error = { phase: 'platform', line: 2, message: 'line 2: seq 3 does not follow seq 7\nsecond line' }
  emit('error', { error })
  emit('result', {
    result: {
      ok: false,
      rows: 0,
      files: 0,
      nonconforming: { config: 0, result: 0 },
      columns: null,
      tree: null,
      warnings: [],
      errors: [error],
      durationsMs: {},
    },
  })
  process.exit(2)
}

const rows = []
for (let next = await lines.next(); !next.done; next = await lines.next()) rows.push(JSON.parse(next.value))
record(rows)
emit('log', { stream: 'pipeline', text: `read ${rows.length} rows of part ${header.part}` })

const outputs = [3, 4].map((fd) => {
  const socket = new Socket({ fd, readable: false, writable: true })
  socket.on('error', () => {})
  return socket
})
const tag = `${header.exportId} part ${header.part} ${header.writeId}`
const analyses = Buffer.from(`PAR1 analyses ${tag}\n${rows.map((row) => `${row.seq}\n`).join('')}PAR1\n`)
const files = Buffer.from(`PAR1 files ${tag}\n${rows.flatMap((row) => row.files.map((file) => `${row.seq} ${file.id} ${file.path}\n`)).join('')}PAR1\n`)

if (mode === 'hang') {
  await Promise.all([write(outputs[0], analyses.subarray(0, 8)), write(outputs[1], files.subarray(0, 8))])
  setInterval(() => {}, 1000)
} else {
  await Promise.all([write(outputs[0], analyses).then(() => close(outputs[0])), write(outputs[1], files).then(() => close(outputs[1]))])
  if (mode === 'kill') process.kill(process.pid, 'SIGKILL')
  if (mode === 'exit3') {
    const error = { phase: 'platform', message: 'writing the files part failed' }
    emit('result', {
      result: {
        ok: false,
        rows: 0,
        files: 0,
        nonconforming: { config: 0, result: 0 },
        columns: null,
        tree: null,
        warnings: [],
        errors: [error],
        durationsMs: {},
      },
    })
    process.exit(3)
  }
  const typed = (schema) => (schema ? 'typed' : 'json')
  const columns = {
    config: { mode: typed(header.schemas.analysisConfig), jsonPaths: [] },
    result: { mode: typed(header.schemas.result), jsonPaths: header.schemas.result ? ['/extra'] : [] },
  }
  const tree = {
    structFieldOrder: mode === 'drift' && header.part > 0 ? 'alphabetical' : 'schema',
    analyses: [
      { name: 'id', type: 'string', nullable: false, source: 'envelope' },
      { name: 'seq', type: 'int64', nullable: false, source: 'envelope' },
      header.schemas.result
        ? {
            name: 'result',
            type: 'struct',
            nullable: true,
            source: 'schema',
            pointer: '',
            fields: [{ name: 'title', type: 'string', nullable: true, source: 'schema', pointer: '/title' }],
          }
        : { name: 'result', type: 'json', nullable: true, source: 'fallback', reason: 'noSchema' },
    ],
    files: [
      { name: 'seq', type: 'int64', nullable: false, source: 'envelope' },
      { name: 'fileId', type: 'string', nullable: false, source: 'envelope' },
      { name: 'path', type: 'string', nullable: true, source: 'envelope' },
    ],
  }
  const fileRows = rows.reduce((total, row) => total + row.files.length, 0)
  const nonconforming = rows.filter((row) => row.result && typeof row.result.title !== 'string').length
  emit('result', {
    result: {
      ok: true,
      rows: mode === 'miscount' ? rows.length - 1 : rows.length,
      files: fileRows,
      nonconforming: { config: 0, result: nonconforming },
      columns,
      tree,
      warnings: [],
      errors: [],
      durationsMs: { write: 1 },
    },
  })
}
