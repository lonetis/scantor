import { Readable, Writable } from 'node:stream'
import type Docker from 'dockerode'
import { extract as tarExtract } from 'tar-stream'
import type { TestRunState } from '#shared/utils/enums'
import type { BuildErrorDoc, DescriptionDoc, FileRefDoc, JobDoc, TaskDoc, TestRunDoc, UploadDoc } from '../../types/documents'
import { useDocker } from '../../utils/docker'
import { ApiError } from '../../utils/errors'
import { FatalJobError, type JobContext, JobDeferredError, type JobKindDefinition } from '../../utils/jobs'
import { useCollections } from '../../utils/mongo'
import { getObjectStream, putObject, safeName, uploadStream } from '../../utils/s3'
import { maskSecrets } from '../../utils/secrets'
import { spacePolicy } from '../../utils/spaces'
import { validateConfigs } from '../configs/validate'
import { referencedUploadIds } from '../catalog/estimate'
import { publishedDisclaimerUrl } from '../disclaimer/settings'
import { builtInOptOutGate, OPT_OUT_TEST_RUN_WAIT_MS, optOutGateMessage } from '../opt-outs/gate'
import { reserveStorage } from '../runtime/uploads'
import { pipelineEnv, runtimeBinary } from '../pipeline/binary'
import { LineSplitter, platformError, type PipelineEvent } from '../pipeline/events'
import { discardTmpSnapshot, type StoredSnapshot } from '../pipeline/snapshot'
import { useBuildSlots } from '../pipeline/slots'
import { MAX_EVENT_LINE_BYTES, runTaskBuild, type TaskBuildOutcome } from '../pipeline/task-build'
import { snapshotTaskToTmp } from '../tasks/follow'
import { injectionArchive, type InjectionUpload, localSpec, OUT_DIR, removeContainer, runTestRunContainer, testRunContainerSpec } from './container'
import { REQUEST_SECRET_KEY, openRequest, validatedSecretsUpdate } from './create'
import { acceptedFiles, analysisFromResult, configIssueMessage, type LocalEvent, parseLocalEvent, resultSeqAccepted } from './events'
import { cancellationFor, openTestRunChannel, publishTestRunEvent, releaseCancellation } from './live'
import { apiTestRun, isTestRunSettled, toApiTestRunAnalysis } from './mappers'

// The `testRun` job (docs/tasks.md §11, docs/architecture.md §11.1 step 5): snapshots the live workspace of the task's
// space, builds the content-addressed draft image `tasks/<taskId>:draft-<packSha256>` (`--skip-check
// --reuse-existing`, never pushed; privileged manifests pass the static check when the task's space may run privileged,
// but the test-run container itself is never privileged), validates the inputs against the described schemas, resolves
// the referenced uploads in the task's space (recorded as `uploadIds`), runs the runtime in local mode in one
// `scantor-t-<id>` container on scantor-egress, and maps its events to `testRunAnalyses`, the S3 logs, the files (they
// count against the space's storage quota) and the SSE stream. The whole run is bounded by SCANTOR_TEST_RUN_TIMEOUT.
// Failures end the test run `failed` with BuildErrors; the job itself only fails for platform problems outside the run.
// In strict opt-out enforcement a test run waits (deferred, at most OPT_OUT_TEST_RUN_WAIT_MS) until the built-in node
// enforces the required blocklist revision on scantor-egress, and checks it again right before its container starts,
// waiting there as long again (in-process: a deferral would build again) for a revision that advanced during the build.

const TEST_RUN_WAIT_MS = 10_000
const KILL_GRACE_MS = 30_000
const STORED_LOG_MAX_BYTES = 10 * 1024 ** 2
const STDERR_TAIL_BYTES = 16 * 1024
/** Longest live `log` line forwarded (the runtime splits lines at 16 KiB). */
const LOG_LINE_MAX_CHARS = 16 * 1024
/** The run keeps at most this many errors (finish stores at most 200). */
const MAX_RUN_ERRORS = 200
const NON_TERMINAL: TestRunState[] = ['queued', 'building', 'running']
/** How long a deferred test run waits before it checks the opt-out gate again. */
const OPT_OUT_RECHECK_MS = 5000

export function draftImageRef(taskId: string, packSha256: string): string {
  return `tasks/${taskId}:draft-${packSha256}`
}

/**
 * The uploads of a test run (docs/tasks.md §11.3): the referenced ids that are uploads of the task's space `spaceId`
 * (never the starter's or the creator's other uploads, by id only), and the ids that are not, in request order.
 */
export async function findTestRunUploads(spaceId: string, ids: readonly string[]): Promise<{ found: UploadDoc[]; missing: string[] }> {
  if (ids.length === 0) return { found: [], missing: [] }
  const docs = await useCollections()
    .uploads.find({ _id: { $in: [...ids] }, spaceId })
    .toArray()
  const byId = new Map(docs.map((doc) => [doc._id, doc]))
  return { found: ids.flatMap((id) => byId.get(id) ?? []), missing: ids.filter((id) => !byId.has(id)) }
}

class TestRunFailure extends Error {
  constructor(
    readonly errors: BuildErrorDoc[],
    readonly state: 'failed' | 'cancelled' = 'failed',
  ) {
    super(errors[0]?.message ?? 'test run failed')
    this.name = 'TestRunFailure'
  }
}

/** NDJSON lines kept for an S3 log object, capped (later lines are dropped after one marker line). */
class StoredLog {
  private readonly lines: string[] = []
  private bytes = 0
  private truncated = false

  append(value: unknown): void {
    const line = JSON.stringify(value)
    if (this.bytes + line.length + 1 > STORED_LOG_MAX_BYTES) {
      if (!this.truncated) {
        this.truncated = true
        this.lines.push(JSON.stringify({ type: 'log', at: new Date().toISOString(), seq: null, stream: 'stderr', text: '[log truncated]' }))
      }
      return
    }
    this.lines.push(line)
    this.bytes += line.length + 1
  }

  async store(key: string): Promise<void> {
    await putObject(key, this.lines.join('\n') + (this.lines.length > 0 ? '\n' : ''), 'application/x-ndjson')
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason ?? new Error('aborted'))
      },
      { once: true },
    )
  })
}

async function waitForTestRun(testRunId: string, signal: AbortSignal): Promise<TestRunDoc | null> {
  const deadline = Date.now() + TEST_RUN_WAIT_MS
  for (;;) {
    const doc = await useCollections().testRuns.findOne({ _id: testRunId })
    if (doc || Date.now() > deadline) return doc
    await sleep(200, signal)
  }
}

async function imageExists(docker: Docker, ref: string): Promise<boolean> {
  try {
    await docker.getImage(ref).inspect()
    return true
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 404) return false
    throw error
  }
}

/** One execution of a test run by the job. */
class TestRunExecution {
  private readonly docker = useDocker()
  private readonly buildLog = new StoredLog()
  private readonly runLog = new StoredLog()
  private readonly analyses = new Map<number, FileRefDoc[]>()
  private readonly expectedFiles = new Map<string, { seq: number; file: FileRefDoc }>()
  private readonly errors: BuildErrorDoc[] = []
  private summary = { analyses: 0, succeeded: 0, failed: 0 }
  private droppedResults = 0
  private endEvent: Extract<LocalEvent, { type: 'end' }> | null = null
  private snapshot: StoredSnapshot | null = null
  /** the container this execution created; cleanup removes exactly it */
  private container: Docker.Container | null = null
  private description: DescriptionDoc | null = null

  constructor(
    private doc: TestRunDoc,
    private readonly ctx: JobContext,
    private readonly signal: AbortSignal,
  ) {}

  private get id(): string {
    return this.doc._id
  }

  private remainingMs(): number {
    const started = this.doc.startedAt ?? new Date()
    return this.ctx.config.testRunTimeoutMs - (Date.now() - started.getTime())
  }

  private checkAborted(): void {
    if (this.signal.aborted) throw this.signal.reason ?? new Error('aborted')
  }

  private async setState(state: TestRunState, set: Record<string, unknown> = {}): Promise<void> {
    const now = new Date()
    const updated = await useCollections().testRuns.findOneAndUpdate(
      { _id: this.id, state: { $in: NON_TERMINAL } },
      { $set: { ...set, state, updatedAt: now } },
      { returnDocument: 'after' },
    )
    if (!updated) throw new TestRunFailure([], 'cancelled')
    this.doc = updated
    publishTestRunEvent(this.id, { event: 'state', data: { state } })
  }

  private async update(set: Record<string, unknown>, unset: Record<string, ''> = {}): Promise<void> {
    const updated = await useCollections().testRuns.findOneAndUpdate(
      { _id: this.id },
      { $set: { ...set, updatedAt: new Date() }, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) },
      { returnDocument: 'after' },
    )
    if (updated) this.doc = updated
  }

  private addError(error: BuildErrorDoc): void {
    if (this.errors.length >= MAX_RUN_ERRORS) return
    this.errors.push(error)
    publishTestRunEvent(this.id, { event: 'error', data: error })
  }

  /**
   * Local-mode output is untrusted (task code can write to the runtime's stdout), so a result is kept only for a seq
   * the run asked for (`0 ≤ seq < limit`) and only once; anything else is dropped (and logged once).
   */
  private acceptsResult(seq: number): boolean {
    if (resultSeqAccepted(seq, this.doc.input.limit, this.analyses)) return true
    if (this.droppedResults === 0) this.ctx.log.warn('dropped a local-mode result outside the run limit or for a stored seq', { testRunId: this.id, seq, limit: this.doc.input.limit })
    this.droppedResults++
    return false
  }

  /** A count of the `end` summary, bounded by the run's limit. */
  private boundedCount(value: unknown): number {
    return Number.isSafeInteger(value) ? Math.min(Math.max(0, value as number), this.doc.input.limit) : 0
  }

  async run(): Promise<void> {
    const { testRunAnalyses, tasks } = useCollections()
    await testRunAnalyses.deleteMany({ testRunId: this.id })
    await this.setState('building', { startedAt: this.doc.startedAt ?? new Date(), errors: [], summary: this.summary })
    if (this.remainingMs() <= 0) throw new TestRunFailure([platformError(`the test run exceeded ${Math.round(this.ctx.config.testRunTimeoutMs / 1000)} s`)])

    const loaded = await tasks.findOne({ _id: this.doc.taskId })
    if (!loaded || loaded.deletingAt) throw new TestRunFailure([platformError('the task was deleted')], 'cancelled')
    const policy = await spacePolicy(loaded)
    if (!policy.exists) throw new TestRunFailure([platformError("the task's space no longer exists")])

    const { outcome, task } = await this.build(loaded, policy.canRunPrivileged)
    const result = outcome.result
    if (outcome.timedOut) throw new TestRunFailure([platformError(`the test run exceeded ${Math.round(this.ctx.config.testRunTimeoutMs / 1000)} s`)])
    if (outcome.exitCode !== 0 || !result?.ok || !result.description || !result.image) {
      const errors = result?.errors?.length ? result.errors : [platformError(`the task pipeline failed (exit ${outcome.exitCode ?? 'none'})`)]
      throw new TestRunFailure(errors)
    }
    this.description = result.description
    const draft = { ref: this.doc.draftImage?.ref ?? '', digest: result.image.digest ?? result.image.id, cached: this.doc.draftImage?.cached ?? false }
    await this.update({ description: result.description, draftImage: draft })

    const request = openRequest(this.doc) ?? {}
    const timeoutMs = request.timeoutMs ?? result.settingsDefaults?.timeoutMs ?? this.doc.input.timeoutMs
    const secretPaths = result.description.secretPaths
    const maskedInput = {
      ...(request.taskConfig ? { taskConfig: maskSecrets(request.taskConfig, secretPaths.taskConfig) } : {}),
      ...(request.scanConfig ? { scanConfig: maskSecrets(request.scanConfig, secretPaths.scanConfig) } : {}),
      ...(request.analysisConfig ? { analysisConfig: maskSecrets(request.analysisConfig, secretPaths.analysisConfig) } : {}),
      limit: this.doc.input.limit,
      maxAttempts: this.doc.input.maxAttempts,
      timeoutMs,
    }
    let validated: Awaited<ReturnType<typeof validateConfigs>>
    try {
      validated = await validateConfigs(
        result.description,
        { taskConfig: request.taskConfig, scanConfig: request.scanConfig, analysisConfig: request.analysisConfig },
        { collection: 'testRuns', id: this.id },
      )
    } catch (error) {
      await this.update({ input: maskedInput })
      if (error instanceof ApiError && error.code === 'configInvalid') {
        const issues = (error.details?.issues as { path: string; message: string }[] | undefined) ?? [{ path: '', message: error.message }]
        throw new TestRunFailure(issues.map((issue) => ({ phase: 'config', message: configIssueMessage(issue) })))
      }
      throw error
    }
    // `input` keeps the configs as requested (secrets masked); the effective configs only reach the container. The
    // per-pointer secrets sit next to `secrets.request`, which stays until the run is terminal: an attempt that is
    // restarted (a lost lease, an orchestrator stop) validates the requested configs again from scratch.
    const secretsUpdate = validatedSecretsUpdate(validated.secrets)
    await this.update({ input: maskedInput, ...secretsUpdate.set }, secretsUpdate.unset)

    const uploads = await this.uploads(task.spaceId, result.description, validated.effective)
    this.checkAborted()
    // The build may have taken minutes: the built-in node must still enforce the opt-out list when the container starts.
    await this.awaitOptOutGate()
    const remaining = this.remainingMs()
    if (remaining <= 0) throw new TestRunFailure([platformError(`the test run exceeded ${Math.round(this.ctx.config.testRunTimeoutMs / 1000)} s`)])
    await this.setState('running')
    const settings = result.settingsDefaults
    const spec = localSpec(
      {
        testRunId: this.id,
        entry: typeof result.manifest?.entry === 'string' ? result.manifest.entry : '',
        taskConfig: validated.effective.taskConfig,
        scanConfig: validated.effective.analysisConfig ? null : validated.effective.scanConfig,
        analysisConfig: validated.effective.analysisConfig ?? null,
        limit: this.doc.input.limit,
        timeoutMs,
        maxAttempts: this.doc.input.maxAttempts,
        backoff: settings?.backoff ?? { initialMs: 5000, factor: 2, maxMs: 600_000, jitter: true },
        maxAnalysesPerProcess: settings?.maxAnalysesPerProcess ?? 1000,
        totalTimeoutMs: remaining,
        uploads: Object.fromEntries(uploads.map((upload) => [upload.id, { sha256: upload.sha256 }])),
        disclaimerUrl: await publishedDisclaimerUrl(),
      },
      this.ctx.config,
    )
    await this.runContainer(result.image.id || draft.ref, settings?.resources ?? { cpus: 1, memoryMiB: 512 }, spec, uploads, remaining)
  }

  /**
   * The second opt-out gate, after the build: an approval during the build can advance the required revision, which
   * the built-in node applies within seconds. Waits like the first gate (a check every OPT_OUT_RECHECK_MS, at most
   * OPT_OUT_TEST_RUN_WAIT_MS and never beyond the run's time), but in-process, since a deferral would build again.
   */
  private async awaitOptOutGate(): Promise<void> {
    const deadline = Date.now() + Math.min(OPT_OUT_TEST_RUN_WAIT_MS, this.remainingMs())
    let gate = await builtInOptOutGate(this.ctx.config)
    while (!gate.ok && Date.now() < deadline) {
      await sleep(Math.min(OPT_OUT_RECHECK_MS, Math.max(0, deadline - Date.now())), this.signal)
      gate = await builtInOptOutGate(this.ctx.config)
    }
    if (!gate.ok) throw new TestRunFailure([platformError(optOutGateMessage(gate.detail))])
  }

  /**
   * Snapshot → `scantor task build -` of the draft image (static checks and describe always run). The snapshot runs on
   * behalf of the starter and follows a task that moved meanwhile once; the task it read is returned.
   */
  private async build(initial: TaskDoc, allowPrivileged: boolean): Promise<{ outcome: TaskBuildOutcome; task: TaskDoc }> {
    const { task, snapshot } = await snapshotTaskToTmp(initial, this.doc.userId, this.signal)
    this.snapshot = snapshot
    const ref = draftImageRef(task._id, this.snapshot.packSha256)
    const cached = await imageExists(this.docker, ref)
    await this.update({ packSha256: this.snapshot.packSha256, draftImage: { ref, digest: '', cached } })
    const release = await useBuildSlots().acquire({ signal: this.signal })
    try {
      const input = await getObjectStream(this.snapshot.tmpKey)
      const outcome = await runTaskBuild({
        input,
        tag: ref,
        expectName: task.name,
        allowPrivileged,
        skipCheck: true,
        reuseExisting: true,
        env: pipelineEnv(this.ctx.config),
        onEvent: (event) => this.onPipelineEvent(event),
        timeoutMs: Math.max(1000, this.remainingMs()),
        signal: this.signal,
        log: this.ctx.log,
      })
      return { outcome, task }
    } finally {
      release()
      await discardTmpSnapshot(this.snapshot)
    }
  }

  private onPipelineEvent(event: PipelineEvent): void {
    this.buildLog.append(event)
    if (event.type === 'log' && event.text !== undefined) {
      publishTestRunEvent(this.id, { event: 'log', data: { seq: null, stream: 'build', text: event.text, at: event.at } })
    } else if (event.type === 'error' && event.error) {
      publishTestRunEvent(this.id, { event: 'error', data: event.error })
    }
  }

  /**
   * Uploads referenced by the effective configs (docs/tasks.md §11.3): uploads of the task's space only, recorded on
   * the run as `uploadIds` and copied into the container. An id of another space is "not found", like an unknown one.
   */
  private async uploads(
    spaceId: string,
    description: DescriptionDoc,
    effective: { taskConfig: Record<string, unknown>; scanConfig: Record<string, unknown> },
  ): Promise<(InjectionUpload & { sha256: string })[]> {
    const ids = [
      ...new Set([
        ...referencedUploadIds(effective.taskConfig, description.uploadPaths.taskConfig ?? []),
        ...referencedUploadIds(effective.scanConfig, description.uploadPaths.scanConfig ?? []),
      ]),
    ]
    if (ids.length === 0) return []
    const { found, missing } = await findTestRunUploads(spaceId, ids)
    if (missing.length > 0) throw new TestRunFailure(missing.map((id) => ({ phase: 'config', message: `upload ${id} not found` })))
    await this.update({ uploadIds: ids })
    return found.map((doc) => ({ id: doc._id, bytes: doc.bytes, sha256: doc.sha256, open: () => getObjectStream(doc.key) }))
  }

  private async runContainer(
    image: string,
    resources: { cpus: number; memoryMiB: number },
    spec: unknown,
    uploads: InjectionUpload[],
    remainingMs: number,
  ): Promise<void> {
    const lines = new LineSplitter(MAX_EVENT_LINE_BYTES, (length) => this.ctx.log.warn('dropped an oversized local-mode event', { bytes: length }))
    let stderrTail = ''
    const stderr = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES)
        callback()
      },
    })
    let chain = Promise.resolve()
    lines.on('data', (line: string) => {
      const event = parseLocalEvent(line)
      if (!event) return
      chain = chain.then(() => this.onLocalEvent(event)).catch((error: unknown) => this.ctx.log.error('handling a local-mode event failed', { err: error }))
    })
    // Rejects when the run is cancelled before the container started; a started container is killed and drained below.
    const { container, exitCode, killed, outputEnded } = await runTestRunContainer({
      docker: this.docker,
      create: testRunContainerSpec({ testRunId: this.id, userId: this.doc.userId, image, resources, capAdd: this.ctx.config.workerCapAdd }),
      archive: () => injectionArchive(runtimeBinary(), spec, uploads),
      stdout: lines,
      stderr,
      killAfterMs: remainingMs + KILL_GRACE_MS,
      signal: this.signal,
      log: this.ctx.log,
      onCreated: (created) => {
        this.container = created
      },
    })
    await Promise.race([outputEnded, new Promise((resolve) => setTimeout(resolve, 5000))])
    lines.end()
    await chain
    this.checkAborted()
    await this.collectFiles(container)
    if (killed === 'timeout') throw new TestRunFailure([...this.errors, platformError(`the test run exceeded ${Math.round(this.ctx.config.testRunTimeoutMs / 1000)} s`)])
    if (!this.endEvent) {
      const detail = stderrTail.trim().split('\n').at(-1) ?? ''
      throw new TestRunFailure([...this.errors, platformError(`the test-run container exited with code ${exitCode} before the run ended${detail ? `: ${detail}` : ''}`)])
    }
  }

  private async onLocalEvent(event: LocalEvent): Promise<void> {
    this.runLog.append(event)
    switch (event.type) {
      case 'log':
        publishTestRunEvent(this.id, {
          event: 'log',
          data: {
            seq: Number.isSafeInteger(event.seq) ? event.seq : null,
            stream: event.stream === 'stderr' ? 'stderr' : 'stdout',
            text: String(event.text ?? '').slice(0, LOG_LINE_MAX_CHARS),
            at: typeof event.at === 'string' ? event.at : new Date().toISOString(),
          },
        })
        return
      case 'result': {
        if (!this.acceptsResult(event.seq)) return
        const doc = analysisFromResult(event, {
          testRunId: this.id,
          userId: this.doc.userId,
          expiresAt: this.doc.expiresAt,
          secretPaths: { analysisConfig: this.description?.secretPaths.analysisConfig ?? [], result: this.description?.secretPaths.result ?? [] },
          maxFiles: this.ctx.config.maxFilesPerAnalysis,
          maxResultBytes: this.ctx.config.maxResultBytes,
          maxConfigBytes: this.ctx.config.maxAnalysisConfigBytes,
          now: new Date(),
        })
        await useCollections().testRunAnalyses.replaceOne({ _id: doc._id }, doc, { upsert: true })
        this.analyses.set(event.seq, doc.files)
        // Only validated files with their canonical path are collected (and keyed by their checked id).
        for (const accepted of acceptedFiles(event, this.ctx.config.maxFilesPerAnalysis)) {
          const ref = doc.files.find((candidate) => candidate.id === accepted.ref.id)
          if (ref) this.expectedFiles.set(accepted.path, { seq: event.seq, file: ref })
        }
        this.summary = {
          analyses: this.summary.analyses + 1,
          succeeded: this.summary.succeeded + (doc.status === 'succeeded' ? 1 : 0),
          failed: this.summary.failed + (doc.status === 'failed' ? 1 : 0),
        }
        await this.update({ summary: this.summary })
        publishTestRunEvent(this.id, { event: 'analysis', data: toApiTestRunAnalysis(doc) })
        return
      }
      case 'error':
        this.addError({ phase: 'schedule', message: String(event.error?.message ?? 'local run failed').slice(0, 4096) })
        return
      case 'end':
        this.endEvent = event
        if (event.summary && typeof event.summary === 'object') {
          this.summary = { analyses: this.boundedCount(event.summary.analyses), succeeded: this.boundedCount(event.summary.succeeded), failed: this.boundedCount(event.summary.failed) }
        }
        return
      default:
        return
    }
  }

  /**
   * CopyFromContainer of /scantor/out: uploads the files the result events listed to `test-runs/<id>/files/…`. Each
   * file counts against the SCANTOR_USER_STORAGE_QUOTA_BYTES of the run's space; a file beyond the quota is not stored.
   */
  private async collectFiles(container: Docker.Container): Promise<void> {
    if (this.expectedFiles.size === 0) return
    const archive = (await container.getArchive({ path: OUT_DIR })) as NodeJS.ReadableStream
    const extractor = tarExtract()
    const maxBytes = this.ctx.config.maxFileBytes
    const skip = (entryStream: { on(event: 'end', listener: () => void): unknown; resume(): unknown }, next: (error?: Error) => void) => {
      entryStream.on('end', () => next())
      entryStream.resume()
    }
    const done = new Promise<void>((resolve, reject) => {
      extractor.on('entry', (header, entryStream, next) => {
        const path = header.name.replace(/^out\//, '').replace(/^\.\//, '')
        const expected = header.type === 'file' ? this.expectedFiles.get(path) : undefined
        const size = header.size ?? 0
        if (!expected || size > maxBytes) {
          skip(entryStream, next)
          return
        }
        reserveStorage(this.doc, size, this.ctx.config.userStorageQuotaBytes).then(
          () => {
            const key = `test-runs/${this.id}/files/${expected.seq}/${expected.file.id}/${safeName(expected.file.name)}`
            // tar-stream entries are streamx streams, which the S3 uploader does not accept as a body.
            const body = Readable.from(entryStream as AsyncIterable<Buffer>, { objectMode: false })
            uploadStream(key, body, expected.file.contentType || 'application/octet-stream', { 'file-id': expected.file.id, name: encodeURIComponent(expected.file.name) })
              .then(() => {
                expected.file.key = key
                next()
              })
              .catch((error: unknown) => next(error as Error))
          },
          (error: unknown) => {
            if (!(error instanceof ApiError && error.code === 'quotaExceeded')) {
              next(error as Error)
              return
            }
            this.addError({ phase: 'platform', message: `file ${expected.file.name} of analysis ${expected.seq} was not stored: the storage quota is exhausted` })
            skip(entryStream, next)
          },
        )
      })
      extractor.on('finish', resolve)
      extractor.on('error', reject)
    })
    ;(archive as unknown as NodeJS.ReadableStream).pipe(extractor as unknown as NodeJS.WritableStream)
    await done
    const { testRunAnalyses } = useCollections()
    for (const [seq, files] of this.analyses) {
      if (files.some((file) => file.key)) await testRunAnalyses.updateOne({ _id: `${this.id}-${seq}` }, { $set: { files, updatedAt: new Date() } })
    }
  }

  /** Final state, logs and the `end` event. */
  async finish(failure: TestRunFailure | null): Promise<void> {
    const { testRuns } = useCollections()
    let state: TestRunState = 'completed'
    let errors = this.errors
    if (failure) {
      state = failure.state
      errors = failure.errors.length > 0 ? failure.errors : this.errors
    } else if (this.endEvent && (this.endEvent.reason === 'scheduleFailed' || this.endEvent.reason === 'startFailed' || this.endEvent.reason === 'timeout' || this.endEvent.reason === 'interrupted')) {
      state = 'failed'
      if (this.endEvent.reason === 'timeout') errors = [...errors, platformError(`the test run exceeded ${Math.round(this.ctx.config.testRunTimeoutMs / 1000)} s`)]
      if (errors.length === 0) errors = [{ phase: 'schedule', message: `the local run ended with ${this.endEvent.reason}` }]
    }
    await Promise.all([
      this.buildLog.store(this.doc.buildLogKey).catch((error: unknown) => this.ctx.log.warn('storing the test-run build log failed', { err: error })),
      this.runLog.store(this.doc.logKey).catch((error: unknown) => this.ctx.log.warn('storing the test-run log failed', { err: error })),
    ])
    const now = new Date()
    await testRuns.updateOne(
      { _id: this.id, state: { $in: NON_TERMINAL } },
      { $set: { state, errors: errors.slice(0, 200), summary: this.summary, finishedAt: now, updatedAt: now }, $unset: { [`secrets.${REQUEST_SECRET_KEY}`]: '' } },
    )
    // A run cancelled meanwhile keeps `cancelled`; the stream reports the stored final state.
    const final = await testRuns.findOne({ _id: this.id })
    if (!final) return
    publishTestRunEvent(this.id, { event: 'state', data: { state: final.state } })
    publishTestRunEvent(this.id, { event: 'end', data: await apiTestRun(final) })
  }

  /**
   * Removes the temporary snapshot and the container this execution created (also one created but never started), by
   * its id and never by its `scantor-t-<id>` name: after a lost lease another runner may already run the test run in a
   * new container of that name. Removing this execution's own container is right also then, since its run is
   * abandoned; a container whose creation this process never saw complete is left to the gc.
   */
  async cleanup(): Promise<void> {
    if (this.snapshot) await discardTmpSnapshot(this.snapshot)
    if (!this.container) return
    await removeContainer(this.docker, this.container.id).catch((error: unknown) =>
      this.ctx.log.warn('removing the test-run container failed', { testRunId: this.id, containerId: this.container?.id, err: error }),
    )
  }
}

/**
 * The opt-out gate before a test run starts (strict mode, docs/nodes.md §9.4): while the built-in node does not enforce
 * the required revision on scantor-egress the job is deferred, for at most OPT_OUT_TEST_RUN_WAIT_MS since the first
 * deferral (job.cursor.optOutWaitSince); then the failure the run ends with. Runs before any cancellation handle or
 * channel is opened, since a deferral would leak them.
 */
async function optOutGateFailure(job: JobDoc, ctx: JobContext): Promise<TestRunFailure | null> {
  const gate = await builtInOptOutGate(ctx.config)
  const waitingSince = typeof job.cursor.optOutWaitSince === 'number' ? job.cursor.optOutWaitSince : null
  if (gate.ok) {
    if (waitingSince !== null) {
      const { optOutWaitSince: _done, ...cursor } = job.cursor
      await ctx.saveCursor(cursor)
    }
    return null
  }
  const since = waitingSince ?? Date.now()
  if (Date.now() - since < OPT_OUT_TEST_RUN_WAIT_MS) {
    await ctx.saveCursor({ ...job.cursor, optOutWaitSince: since })
    throw new JobDeferredError(new Date(Date.now() + OPT_OUT_RECHECK_MS), 'the opt-out list is not applied on the built-in node')
  }
  return new TestRunFailure([platformError(optOutGateMessage(gate.detail))])
}

async function runTestRun(job: JobDoc, ctx: JobContext): Promise<void> {
  const testRunId = String(job.params.testRunId ?? job.subject.id)
  const doc = await waitForTestRun(testRunId, ctx.signal)
  if (!doc) throw new FatalJobError('notFound', `test run ${testRunId} does not exist`)
  if (isTestRunSettled(doc)) return
  const optOutFailure = await optOutGateFailure(job, ctx)
  const cancel = cancellationFor(testRunId)
  const signal = AbortSignal.any([ctx.signal, cancel.signal])
  openTestRunChannel(testRunId)
  const execution = new TestRunExecution(doc, ctx, signal)
  try {
    try {
      if (optOutFailure) throw optOutFailure
      await execution.run()
      await execution.finish(null)
    } catch (error) {
      if (cancel.signal.aborted) {
        await execution.finish(new TestRunFailure([], 'cancelled'))
        return
      }
      // Stopped or lease lost: the runner requeues the job (or another runner owns it); the run restarts from scratch.
      if (ctx.signal.aborted) return
      if (error instanceof TestRunFailure) {
        await execution.finish(error)
        return
      }
      ctx.log.error('test run failed', { testRunId, err: error })
      const message = error instanceof ApiError ? error.message : 'internal error'
      await execution.finish(new TestRunFailure([platformError(message)]))
    }
  } finally {
    releaseCancellation(testRunId, cancel)
    await execution.cleanup()
  }
}

export const testRunJobKind: JobKindDefinition = {
  component: 'api',
  concurrency: (config) => config.testRunConcurrency,
  maxAttempts: 2,
  backoff: { initialMs: 5000, maxMs: 30_000 },
  handler: runTestRun,
  async onFailed(job, error) {
    const testRunId = String(job.params.testRunId ?? job.subject.id)
    const now = new Date()
    await useCollections().testRuns.updateOne(
      { _id: testRunId, state: { $in: NON_TERMINAL } },
      { $set: { state: 'failed', errors: [platformError(error.message)], finishedAt: now, updatedAt: now }, $unset: { [`secrets.${REQUEST_SECRET_KEY}`]: '' } },
    )
  },
}
