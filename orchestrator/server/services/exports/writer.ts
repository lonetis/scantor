import { Readable } from 'node:stream'
import type { Logger } from '../../utils/logger'
import type { ExportWriterHeader, ExportWriterResult, PipelineEvent } from '../pipeline/events'
import { type OutputReader, type PipelineCommandOutcome, runPipelineCommand } from '../pipeline/task-build'

// The export writer driver (docs/data-model.md §4.14, docs/architecture.md §11.12, security.md DL-15): one
// `scantor exports write-parquet - --output-fd 3 --files-fd 4 --events ndjson` subprocess per part of a parquet export.
// Its stdin carries the header (schemas/export-writer.schema.json: the schema snapshot and the bounds), then one masked
// row per line; it writes the analyses part to fd 3 and the files part to fd 4 and ends with an ExportWriterResult on
// stdout. Exit codes: 0 ok, 2 invalid input, 3 platform. The subprocess gets no key, credential or link (it neither
// signs nor links) and runs with GOMEMLIMIT and two threads; a wall-clock limit per part kills it.

/**
 * Wall-clock limit of one part: the writer subprocess, reading the analyses it is fed and both uploads. A part stops
 * reading analyses after half of it (EXPORT_PART_FEED_BUDGET_MS, parquet-job.ts), so a selective filter cannot use it up.
 */
export const EXPORT_PART_TIMEOUT_MS = 3_600_000

export function exportWriterArgs(): string[] {
  return ['exports', 'write-parquet', '-', '--output-fd', '3', '--files-fd', '4', '--events', 'ndjson']
}

/** The system PATH of the writer, which runs nothing else (the orchestrator reads its own environment only in config.ts). */
const WRITER_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

/** The whole environment of the writer: never SCANTOR_SECRET, S3 or MongoDB credentials or a derived key. */
export function exportWriterEnv(memoryBytes: number): Record<string, string> {
  return { PATH: WRITER_PATH, HOME: '/tmp', GOMEMLIMIT: String(memoryBytes), GOMAXPROCS: '2' }
}

export interface ExportWriterOptions {
  header: ExportWriterHeader
  /** the row lines (each ending with a newline), streamed after the header */
  rows: Readable
  /** reads the analyses part from fd 3 to its end */
  analysesOutput: OutputReader
  /** reads the files part from fd 4 to its end */
  filesOutput: OutputReader
  /** GOMEMLIMIT of the subprocess */
  memoryBytes: number
  timeoutMs: number
  signal: AbortSignal
  log: Logger
}

function logEvent(log: Logger, event: PipelineEvent): void {
  if (event.type === 'result') return
  log.debug('export writer event', { type: event.type, text: event.text?.slice(0, 1000), error: event.error })
}

/** Runs the writer for one part to completion and returns its outcome. Never rejects for writer failures. */
export async function runExportWriter(options: ExportWriterOptions): Promise<PipelineCommandOutcome<ExportWriterResult>> {
  const { header, rows, log } = options
  async function* lines(): AsyncGenerator<string> {
    yield `${JSON.stringify(header)}\n`
    yield* rows
  }
  const input = Readable.from(lines())
  try {
    return await runPipelineCommand<ExportWriterResult>(exportWriterArgs(), {
      input,
      env: exportWriterEnv(options.memoryBytes),
      onEvent: (event) => logEvent(log, event),
      outputs: { 3: options.analysesOutput, 4: options.filesOutput },
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      log,
    })
  } finally {
    // A writer that ended early leaves the rows unread: closing them closes the analyses cursor behind them.
    input.destroy()
    rows.destroy()
  }
}
