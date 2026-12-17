import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { PipelineEvent } from '../../../server/services/pipeline/events'
import {
  type PipelineCommandOptions,
  runPipelineCommand,
  runTaskBuild,
  taskBuildArgs,
  type TaskBuildOptions,
} from '../../../server/services/pipeline/task-build'
import { classifyRevisionBuild, pushGateHandshake } from '../../../server/services/revisions/build'
import { LeaseLostError } from '../../../server/utils/jobs'
import { type Logger, useLogger } from '../../../server/utils/logger'

// The task-pipeline driver with a fake `scantor task build` subprocess (docs/testing.md §4.2, security.md BLD-9):
// event decoding, the push gate on fd 3, the wall-clock limit and the image-size cap; and with a fake command of two
// outputs (like `exports write-parquet`): fd 3 and fd 4 read side by side, each cut with an error when the subprocess
// stops, times out or the other reader fails.

const FAKE = fileURLToPath(new URL('./fake-task-build.mjs', import.meta.url))
const FAKE_OUTPUTS = fileURLToPath(new URL('./fake-pipeline-outputs.mjs', import.meta.url))
const log = useLogger('test')

function run(mode: string, options: Partial<TaskBuildOptions> = {}) {
  const events: PipelineEvent[] = []
  const outcome = runTaskBuild({
    input: Readable.from([Buffer.from('pack-bytes')]),
    tag: 'localhost:5000/tasks/t:r',
    expectName: 'echo',
    allowPrivileged: false,
    env: { PATH: process.env.PATH ?? '', FAKE_MODE: mode },
    onEvent: (event) => {
      events.push(event)
    },
    timeoutMs: 10_000,
    log,
    binary: FAKE,
    ...options,
  })
  return { outcome, events }
}

describe('taskBuildArgs', () => {
  it('builds the revision and draft invocations of docs/tasks.md §9.1', () => {
    expect(taskBuildArgs({ tag: 'localhost:5000/tasks/t:r', expectName: 'echo', allowPrivileged: true, push: true })).toEqual([
      'task', 'build', '-', '--tag', 'localhost:5000/tasks/t:r', '--push', '--push-gate', '3', '--expect-name', 'echo', '--allow-privileged', '--events', 'ndjson',
    ])
    expect(taskBuildArgs({ tag: 'tasks/t:draft-abc', expectName: 'echo', allowPrivileged: false, skipCheck: true, reuseExisting: true })).toEqual([
      'task', 'build', '-', '--tag', 'tasks/t:draft-abc', '--expect-name', 'echo', '--skip-check', '--reuse-existing', '--events', 'ndjson',
    ])
  })
})

describe('runTaskBuild', () => {
  it('streams the pack in and decodes events in order up to the result', async () => {
    const { outcome, events } = run('ok')
    const result = await outcome
    expect(result.exitCode).toBe(0)
    expect(result.result?.image?.digest).toBe('sha256:d')
    expect(result.outputError).toBeNull()
    expect(events.map((event) => event.seq)).toEqual([0, 1])
    expect(events[0]!.text).toContain('read 10 bytes')
  })

  it('refuses to combine the push gate with an output reader: both use fd 3', () => {
    expect(() =>
      runPipelineCommand(['task', 'build', '-'], {
        input: Readable.from([]),
        push: true,
        output: async () => {},
        env: {},
        onEvent: () => {},
        timeoutMs: 1000,
        log,
        binary: FAKE,
      }),
    ).toThrow(/push and output/)
  })

  it('answers the push gate after the handshake', async () => {
    const gates: string[] = []
    const { outcome } = run('gate', {
      push: true,
      pushGate: async () => {
        gates.push('asked')
      },
    })
    const result = await outcome
    expect(gates).toEqual(['asked'])
    expect(result.exitCode).toBe(0)
    expect(result.result?.ok).toBe(true)
  })

  it('closes the gate when the handshake fails', async () => {
    const { outcome } = run('gate', {
      push: true,
      pushGate: async () => {
        throw new Error('lease lost')
      },
    })
    const result = await outcome
    expect(result.exitCode).toBe(3)
    expect(result.result?.errors[0]?.message).toBe('push gate closed')
  })

  it('kills a pipeline that exceeds its wall-clock limit', async () => {
    const { outcome } = run('hang', { timeoutMs: 300 })
    const result = await outcome
    expect(result.timedOut).toBe(true)
    expect(result.exitCode).toBeNull()
  })

  it('does not report an event handler failure of a stopped build as an error', async () => {
    const entries: { level: string; message: string }[] = []
    const record = (level: string) => (message: string) => {
      entries.push({ level, message })
    }
    const recording = { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') } as unknown as Logger
    const controller = new AbortController()
    // The cursor write of a job cancelled meanwhile: the runner aborts the job's signal, then throws.
    const stopping = (event: PipelineEvent) => {
      if (event.type !== 'result') return
      controller.abort(new LeaseLostError('j'))
      throw new LeaseLostError('j')
    }
    await run('ok', { log: recording, signal: controller.signal, onEvent: stopping }).outcome
    expect(entries.filter((entry) => entry.level === 'error' || entry.level === 'warn')).toEqual([])
    expect(entries).toContainEqual({ level: 'debug', message: 'a task pipeline event was not handled: the build was stopped' })

    entries.length = 0
    const failing = (event: PipelineEvent) => {
      if (event.type === 'result') throw new Error('mongo down')
    }
    await run('ok', { log: recording, onEvent: failing }).outcome
    expect(entries).toContainEqual({ level: 'error', message: 'handling a task pipeline event failed' })
  })

  it('reports aborts', async () => {
    const controller = new AbortController()
    const { outcome } = run('hang', { signal: controller.signal })
    setTimeout(() => controller.abort(), 200)
    expect((await outcome).aborted).toBe(true)
  })
})

describe('runPipelineCommand with outputs on fd 3 and fd 4', () => {
  interface Written {
    written: Record<string, { bytes: number; sha256: string }>
  }

  /** Reads a whole stream; rejects when it ends with an error. */
  async function readAll(stream: Readable): Promise<Buffer> {
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks)
  }

  function runOutputs(mode: string, options: Partial<PipelineCommandOptions> & { fds?: string } = {}) {
    const { fds = '3,4', ...rest } = options
    const read: Record<number, Buffer | Error> = {}
    const reader = (fd: number) => async (stream: Readable) => {
      try {
        read[fd] = await readAll(stream)
      } catch (error) {
        read[fd] = error as Error
        throw error
      }
    }
    const outcome = runPipelineCommand<Written>(['exports', 'write-parquet', '-', '--output-fd', '3', '--files-fd', '4'], {
      input: Readable.from([Buffer.from('{"v":1}\n')]),
      env: { PATH: process.env.PATH ?? '', FAKE_MODE: mode, FAKE_FDS: fds },
      onEvent: () => {},
      outputs: { 3: reader(3), 4: reader(4) },
      timeoutMs: 10_000,
      log,
      binary: FAKE_OUTPUTS,
      ...rest,
    })
    return { outcome, read }
  }

  const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

  it('reads both outputs to their ends beside the events', async () => {
    const { outcome, read } = runOutputs('ok')
    const result = await outcome
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, aborted: false, outputError: null })
    for (const fd of [3, 4]) {
      const data = read[fd] as Buffer
      expect(data.toString().startsWith(`part on fd ${fd}\n`), `fd ${fd}`).toBe(true)
      expect(result.result?.written[String(fd)]).toEqual({ bytes: data.length, sha256: sha256(data) })
    }
  })

  it('takes `output` as the reader of fd 3 and reads fd 4 alone', async () => {
    const shorthand: Buffer[] = []
    const both = await runOutputs('ok', {
      output: async (stream) => {
        shorthand.push(await readAll(stream))
      },
      outputs: { 4: async (stream) => void (await readAll(stream)) },
    }).outcome
    expect(both.outputError).toBeNull()
    expect(shorthand[0]!.toString()).toContain('part on fd 3')

    let fd4: Buffer | null = null
    const alone = await runOutputs('ok', {
      fds: '4',
      outputs: {
        4: async (stream) => {
          fd4 = await readAll(stream)
        },
      },
    }).outcome
    expect(alone).toMatchObject({ exitCode: 0, outputError: null })
    expect(alone.result?.written['4']?.bytes).toBe(fd4!.length)
  })

  it('refuses two readers of fd 3 and a reader of fd 3 beside the push gate', () => {
    const base = { input: Readable.from([]), env: {}, onEvent: () => {}, timeoutMs: 1000, log, binary: FAKE_OUTPUTS }
    expect(() => runPipelineCommand([], { ...base, output: async () => {}, outputs: { 3: async () => {} } })).toThrow(/one reader of fd 3/)
    expect(() => runPipelineCommand([], { ...base, push: true, outputs: { 3: async () => {} } })).toThrow(/push and output/)
  })

  it('kills the subprocess and cuts the other output with an error when one reader fails', async () => {
    const started = Date.now()
    let fd3: Buffer | Error | null = null
    const outcome = runOutputs('hang', {
      outputs: {
        3: async (stream) => {
          fd3 = await readAll(stream).catch((error: unknown) => error as Error)
        },
        4: async (stream) => {
          await new Promise<void>((resolve) => stream.once('data', () => resolve()))
          throw new Error('upload refused')
        },
      },
    })
    const result = await outcome.outcome
    expect(result.outputError?.message).toBe('upload refused')
    expect(result.exitCode).toBeNull()
    expect(result.timedOut).toBe(false)
    // fd 3 never ends normally: a cut-off part must not look complete.
    expect(fd3).toBeInstanceOf(Error)
    expect((fd3 as unknown as Error).message).toMatch(/output of fd 4 failed/)
    expect(Date.now() - started).toBeLessThan(8000)
  })

  it('cuts both outputs with an error when the subprocess times out or is stopped', async () => {
    const timedOut = runOutputs('hang', { timeoutMs: 500 })
    const timeoutResult = await timedOut.outcome
    expect(timeoutResult.timedOut).toBe(true)
    expect(timeoutResult.outputError?.message).toMatch(/wall-clock limit/)
    for (const fd of [3, 4]) expect((timedOut.read[fd] as Error).message, `fd ${fd}`).toMatch(/wall-clock limit/)

    const controller = new AbortController()
    const stopped = runOutputs('hang', { signal: controller.signal })
    setTimeout(() => controller.abort(), 300)
    const stopResult = await stopped.outcome
    expect(stopResult.aborted).toBe(true)
    expect(stopResult.outputError?.message).toMatch(/stopped/)
    for (const fd of [3, 4]) expect((stopped.read[fd] as Error).message, `fd ${fd}`).toMatch(/stopped/)
  })

  it('aborts every reader that outlives the subprocess at the wall-clock limit', async () => {
    const waited: number[] = []
    const stall = (fd: number) => async (stream: Readable, signal: AbortSignal) => {
      await readAll(stream)
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            waited.push(fd)
            reject(signal.reason as Error)
          },
          { once: true },
        ),
      )
    }
    const result = await runOutputs('ok', { timeoutMs: 2000, outputs: { 3: stall(3), 4: stall(4) } }).outcome
    expect(result).toMatchObject({ exitCode: 0, timedOut: true })
    expect(result.outputError?.message).toMatch(/wall-clock limit/)
    expect(waited.sort()).toEqual([3, 4])
  })
})

describe('classifyRevisionBuild', () => {
  const config = { maxImageBytes: 10 ** 9 }

  it('accepts a pushed image within the size cap', async () => {
    expect(classifyRevisionBuild(await run('ok').outcome, config, 1000).state).toBe('ready')
  })

  it('fails images above SCANTOR_MAX_IMAGE_BYTES', async () => {
    const verdict = classifyRevisionBuild(await run('big').outcome, config, 1000)
    expect(verdict).toMatchObject({ state: 'failed', errors: [{ phase: 'build' }] })
  })

  it('fails content errors (exit 2) with the pipeline errors', async () => {
    const verdict = classifyRevisionBuild(await run('content').outcome, config, 1000)
    expect(verdict).toMatchObject({ state: 'failed', errors: [{ phase: 'static', file: 'Dockerfile', line: 3 }] })
  })

  it('retries platform failures (exit 3, no result)', async () => {
    const verdict = classifyRevisionBuild(await run('crash').outcome, config, 1000)
    expect(verdict.state).toBe('retry')
    expect(verdict.state === 'retry' && verdict.errors[0]?.message).toContain('docker unreachable')
  })

  it('fails timeouts as platform errors', async () => {
    const verdict = classifyRevisionBuild(await run('hang', { timeoutMs: 200 }).outcome, config, 200)
    expect(verdict).toMatchObject({ state: 'failed', errors: [{ phase: 'platform' }] })
  })
})

describe('pushGateHandshake', () => {
  it('waits while the registryGc lock is held (docs/deployment.md §14.1)', async () => {
    const phases: string[] = []
    const held = [true, true, false]
    await pushGateHandshake(
      {
        saveCursor: async (cursor) => {
          phases.push(String(cursor.phase))
        },
      },
      new AbortController().signal,
      async () => held.shift() ?? false,
      1,
    )
    expect(phases).toEqual(['push', 'waitRegistry', 'push', 'waitRegistry', 'push'])
  })
})
