import { createServer, request, type Server } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDisclaimerServer } from '../../server/services/disclaimer/listener'
import { createEditorServer } from '../../server/services/editor/listener'
import { FailureLimiter } from '../../server/utils/failure-limiter'
import { closeServer, listenWithRetry } from '../../server/utils/http-listener'
import { configureLogger, useLogger } from '../../server/utils/logger'

// The shared plumbing of the editor listener (docs/editor.md §8.1) and the disclaimer listener (docs/api.md §9): the
// EADDRINUSE retry while Nitro reloads, the close that ends open connections, and the 400 for unparsable requests.

let lines: Record<string, unknown>[] = []
const log = useLogger('http-listener-test')

beforeEach(() => {
  lines = []
  configureLogger({ level: 'debug', format: 'json', write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) })
})

afterEach(() => {
  configureLogger({ level: 'error', write: () => {} })
})

const LISTENERS: [string, () => Server][] = [
  [
    'editor listener',
    () =>
      createEditorServer({
        editorUrl: 'https://editor.example.com',
        publicUrl: 'https://scantor.example.com',
        isTrustedProxy: () => false,
        sessions: {} as never,
        proxy: {} as never,
        limiter: new FailureLimiter(),
        log,
      }),
  ],
  [
    'disclaimer listener',
    () =>
      createDisclaimerServer({
        disclaimerUrl: 'https://disclaimer.example.com',
        isTrustedProxy: () => false,
        limiter: new FailureLimiter(10, 60_000, 100_000),
        getLimiter: new FailureLimiter(600, 60_000, 100_000),
        isSandboxPeer: () => false,
        submissionLimit: 5,
        retentionDays: 90,
        loadState: async () => Promise.reject(new Error('not used')),
        submit: async () => Promise.reject(new Error('not used')),
        recordOutcome: () => {},
        log,
      }),
  ],
]

describe('listenWithRetry', () => {
  it('retries a port in use within the allowed time, and fails at once without it', async () => {
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, resolve))
    const busy = (blocker.address() as AddressInfo).port
    const first = createServer()
    // node:http registers listeners of its own; the attempt must leave none of its own behind.
    const before = { listening: first.listenerCount('listening'), error: first.listenerCount('error') }
    await expect(listenWithRetry(first, busy, { name: 'test listener', retryAddressInUseMs: 0, log })).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect({ listening: first.listenerCount('listening'), error: first.listenerCount('error') }).toEqual(before)
    const second = createServer()
    const listening = listenWithRetry(second, busy, { name: 'test listener', retryAddressInUseMs: 5_000, log })
    setTimeout(() => blocker.close(), 200)
    await listening
    expect((second.address() as AddressInfo).port).toBe(busy)
    expect(lines.filter((line) => line.msg === 'test listener port in use; retrying')[0]).toMatchObject({ level: 'warn', port: busy })
    expect(second.listenerCount('error')).toBe(before.error)
    await closeServer(second)
    await closeServer(first)
  })
})

describe('closeServer', () => {
  it('ends open keep-alive connections and counts a listener that is not running as closed', async () => {
    const server = createServer((_req, res) => res.end('ok'))
    await listenWithRetry(server, 0, { name: 'test listener', retryAddressInUseMs: 0, log })
    const port = (server.address() as AddressInfo).port
    const socketClosed = new Promise<void>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/', headers: { connection: 'keep-alive' } }, (res) => {
        res.resume()
        res.on('end', () => {
          req.socket?.once('close', () => resolve())
          void closeServer(server)
        })
      })
      req.on('error', reject)
      req.end()
    })
    await socketClosed
    expect(server.listening).toBe(false)
    await expect(closeServer(server)).resolves.toBeUndefined()
  })
})

describe('answerClientError', () => {
  it.each(LISTENERS)('makes the %s answer an unparsable request with 400 and close the connection', async (name, create) => {
    const server = create()
    await listenWithRetry(server, 0, { name, retryAddressInUseMs: 0, log })
    try {
      const port = (server.address() as AddressInfo).port
      const answer = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => socket.write('NOT A REQUEST\r\n\r\n'))
        const chunks: Buffer[] = []
        socket.on('data', (chunk: Buffer) => chunks.push(chunk))
        socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        socket.on('error', reject)
      })
      expect(answer).toBe('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      expect(lines.some((line) => line.msg === `${name} client error` && line.level === 'debug')).toBe(true)
    } finally {
      await closeServer(server)
    }
  })
})
