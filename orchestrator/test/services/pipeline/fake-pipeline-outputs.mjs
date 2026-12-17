#!/usr/bin/env node
// A fake pipeline command with two outputs (like `scantor exports write-parquet --output-fd 3 --files-fd 4`) for the
// driver tests: reads stdin to its end, writes to the fds FAKE_FDS names (default "3,4") and NDJSON events to stdout,
// and behaves as FAKE_MODE says:
//   ok    a payload on each fd, then a result with each payload's size and SHA-256 (exit 0)
//   hang  the first bytes on each fd, then nothing until it is killed
import { createHash } from 'node:crypto'
import { Socket } from 'node:net'

const mode = process.env.FAKE_MODE ?? 'ok'
const fds = (process.env.FAKE_FDS ?? '3,4').split(',').map(Number)
let seq = 0
const emit = (phase, type, fields) => process.stdout.write(`${JSON.stringify({ v: 1, seq: seq++, at: new Date().toISOString(), phase, type, ...fields })}\n`)

let input = 0
for await (const chunk of process.stdin) input += chunk.length
emit('platform', 'log', { stream: 'pipeline', text: `read ${input} bytes; args ${process.argv.slice(2).join(' ')}` })

const outputs = fds.map((fd) => {
  const socket = new Socket({ fd, readable: false, writable: true })
  socket.on('error', () => {})
  return { fd, socket, payload: Buffer.from(`part on fd ${fd}\n`.repeat(4000)) }
})
const write = (socket, data) => new Promise((resolve) => socket.write(data, () => resolve()))
const close = (socket) => new Promise((resolve) => socket.end(resolve))

if (mode === 'hang') {
  await Promise.all(outputs.map(({ socket, payload }) => write(socket, payload.subarray(0, 1024))))
  setInterval(() => {}, 1000)
} else {
  await Promise.all(outputs.map(({ socket, payload }) => write(socket, payload).then(() => close(socket))))
  const written = Object.fromEntries(
    outputs.map(({ fd, payload }) => [fd, { bytes: payload.length, sha256: createHash('sha256').update(payload).digest('hex') }]),
  )
  emit('platform', 'result', { result: { ok: true, written, errors: [], warnings: [], durationsMs: {} } })
}
