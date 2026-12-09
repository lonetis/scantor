import type { Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Logger } from './logger'

/*
 * The plumbing of the orchestrator's own node:http listeners outside Nitro: the editor origin on :3001
 * (services/editor/listener.ts, docs/editor.md §8.1) and the disclaimer page on :3002 (services/disclaimer/listener.ts,
 * docs/api.md §9). Starting, stopping and the answer to a malformed request live here once, so a fix reaches both.
 */

/** How long a listener waits before it tries a port in use again. */
const RETRY_DELAY_MS = 500

/**
 * The `clientError` handler of a listener: a request node:http cannot parse gets a bare 400 and its connection closes;
 * `name` labels the debug line ("editor listener", "disclaimer listener").
 */
export function answerClientError(name: string, log: Logger): (error: Error, socket: Duplex) => void {
  return (error, socket) => {
    log.debug(`${name} client error`, { err: error })
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    else socket.destroy()
  }
}

/**
 * Listens on `port`. In development Nitro reloads while the previous listener may still hold the port, so EADDRINUSE is
 * retried for `retryAddressInUseMs`; `name` labels the warning.
 */
export async function listenWithRetry(server: Server, port: number, options: { name: string; retryAddressInUseMs: number; log: Logger }): Promise<void> {
  const deadline = Date.now() + options.retryAddressInUseMs
  for (;;) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port)
      })
      return
    } catch (error) {
      const inUse = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      if (!inUse || Date.now() >= deadline) throw error
      options.log.warn(`${options.name} port in use; retrying`, { port })
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    }
  }
}

/** Closes a listener and every connection it still holds; a listener that is not running counts as closed. */
export async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
      else resolve()
    })
  })
}
