import type { Readable, Writable } from 'node:stream'
import type { Config } from '../../utils/config'
import { ensureSpaceDirsWith, executeHelper, executeMove, GroupGoneError, useHelperRuntime } from './executor'
import { checkHelperResult, HelperError, type HelperErrorContext, isHelperCode, parseHelperStdout } from './protocol'
import { groupSpace, type HelperTarget, personalSpace, spaceFlags, spaceKey, type WorkspaceSpace } from './space'
import type {
  CommitExpectation,
  CommitOutput,
  DeleteFilesOutput,
  ExtractOutput,
  FolderKind,
  FolderRef,
  GitCloneOutput,
  GitPullOutput,
  HelperOp,
  HelperResult,
  HelperRunOptions,
  ListOutput,
  ReadOutput,
  SnapshotSummary,
  WorkspaceFolder,
  WorkspaceSummary,
  WriteFilesOutput,
} from './types'

// Typed workspace operations (docs/editor.md §9.4): each builds the exact flags of `scantor workspace <op>`, runs the
// helper and parses its single JSON document. Limits are passed as flags, never through the environment
// (docs/editor.md §9.2). Every operation on a workspace takes a HelperTarget first: the space whose workspace it acts on
// (the document's space: `helperTarget(doc, actorId)`, never its creator) and the acting user, whose helper slots it
// uses. Folder operations take a FolderRef: a task name, or `{script: name}` for a script folder (`--script <name>`);
// the helper alone maps it to a path.

export const FILE_LIST_MAX_ENTRIES = 5000
export const FILE_READ_MAX_BYTES = 1024 ** 2

function limitFlags(config: Config, which: { files?: boolean; bytes?: boolean; workspace?: boolean; pack?: boolean }): string[] {
  const flags: string[] = []
  if (which.files) flags.push('--max-files', String(config.taskMaxFiles))
  if (which.bytes) flags.push('--max-bytes', String(config.taskMaxBytes))
  if (which.workspace) flags.push('--max-workspace-bytes', String(config.workspaceMaxBytes))
  if (which.pack) flags.push('--max-pack-bytes', String(config.taskMaxPackBytes))
  return flags
}

/** The run options of a target: the space it mounts and the actor whose slots it uses. */
function on(target: HelperTarget): Pick<HelperRunOptions, 'space' | 'actorId'> {
  return target.actorId === undefined ? { space: target.space } : { space: target.space, actorId: target.actorId }
}

async function runJson<T>(op: HelperOp, options: HelperRunOptions, secrets: readonly string[] = [], context: HelperErrorContext = {}): Promise<T> {
  const result = await executeHelper(op, options)
  checkHelperResult(op, result, secrets, context)
  return parseHelperStdout<T>(op, result)
}

function config(): Config {
  return useHelperRuntime().config
}

/** The kind and name of a folder reference (a bare string is a task name). */
export function folderOf(ref: FolderRef): { kind: FolderKind; name: string } {
  if (typeof ref === 'string') return { kind: 'task', name: ref }
  return ref.script !== undefined ? { kind: 'script', name: ref.script } : { kind: 'task', name: ref.task }
}

/** The helper flags that address a folder: `--task <name>` or `--script <name>`. */
export function folderArgs(ref: FolderRef): string[] {
  const { kind, name } = folderOf(ref)
  return [`--${kind}`, name]
}

// ── space directories ───────────────────────────────────────────────────────

/**
 * Creates the directories of a space once per process (`init`): a user's workspace and editor home directories, or a
 * group's workspace `groups/<groupId>`. Every other operation does it itself; the editor calls it for the user and each
 * group before it mounts their subpaths (Docker refuses a missing subpath).
 */
export function ensureSpaceDirs(space: WorkspaceSpace): Promise<void> {
  return ensureSpaceDirsWith(useHelperRuntime(), space)
}

/** Removes the user's workspace and editor-home directories (`purge --user`, user deletion); group workspaces stay. */
export async function purgeUserDirs(userId: string): Promise<{ removed: string[] }> {
  const space = personalSpace(userId)
  return runJson('purge', { space, args: spaceFlags(space) })
}

/**
 * Removes a group's workspace `groups/<groupId>` (`purge --group`, group deletion), under the group space's exclusive
 * lock; untracked folders members created in their editors go with it.
 */
export async function purgeGroupDirs(groupId: string): Promise<{ removed: string[] }> {
  const space = groupSpace(groupId)
  return runJson('purge', { space, args: spaceFlags(space) })
}

/**
 * Moves a task or script folder from one space's workspace into another's (`move`, rebinding a task or script). It
 * initialises the target space, holds the exclusive locks of both spaces in sorted key order and checks the target
 * workspace cap. Idempotent: when the folder is already in the target (and gone from the source) it answers
 * `{moved: false}`. Fails with HelperError: helper code `exists` (409 alreadyExists: a folder of that name is in the
 * target, also an untracked one), `notFound` (404: in neither space), `workspaceFull` (413 payloadTooLarge), `invalidPath`
 * (422: a symlink in either path).
 */
export async function moveFolder(input: { from: WorkspaceSpace; to: WorkspaceSpace; actorId?: string }, folder: FolderRef): Promise<{ moved: boolean }> {
  const op: HelperOp = 'move'
  const result = await executeMove({
    from: input.from,
    to: input.to,
    actorId: input.actorId,
    args: ['--from', spaceKey(input.from), '--to', spaceKey(input.to), ...folderArgs(folder), ...limitFlags(config(), { workspace: true })],
  })
  checkHelperResult(op, result)
  return parseHelperStdout<{ moved: boolean }>(op, result)
}

// ── browsing ────────────────────────────────────────────────────────────────

export async function listFiles(target: HelperTarget, folder: FolderRef, options: { path: string; recursive: boolean }): Promise<ListOutput> {
  return runJson('list', {
    ...on(target),
    args: [...folderArgs(folder), '--path', options.path, `--recursive=${options.recursive}`, '--max-entries', String(FILE_LIST_MAX_ENTRIES)],
  })
}

/** `list --archive`: lists a revision snapshot streamed on stdin (no volume mounted; the actor's helper slots). */
export async function listArchive(actorId: string, archive: Readable, options: { path: string; recursive: boolean }): Promise<ListOutput> {
  return runJson('list', {
    actorId,
    stdin: archive,
    args: ['--archive', '--path', options.path, `--recursive=${options.recursive}`, '--max-entries', String(FILE_LIST_MAX_ENTRIES)],
  })
}

export async function readFile(target: HelperTarget, folder: FolderRef, path: string): Promise<ReadOutput> {
  return runJson('read', { ...on(target), args: [...folderArgs(folder), '--path', path, '--max-bytes', String(FILE_READ_MAX_BYTES)] })
}

/** `read --archive`: reads one file of a revision snapshot streamed on stdin (no volume mounted; the actor's helper slots). */
export async function readArchive(actorId: string, archive: Readable, path: string): Promise<ReadOutput> {
  return runJson('read', { actorId, stdin: archive, args: ['--archive', '--path', path, '--max-bytes', String(FILE_READ_MAX_BYTES)] })
}

// ── writing ─────────────────────────────────────────────────────────────────

export type FileContentInput = string | { base64: string }

export async function writeFiles(target: HelperTarget, folder: FolderRef, files: Record<string, FileContentInput>): Promise<WriteFilesOutput> {
  return runJson('write-files', {
    ...on(target),
    stdin: Buffer.from(JSON.stringify({ files }), 'utf8'),
    args: [...folderArgs(folder), ...limitFlags(config(), { files: true, bytes: true, workspace: true })],
  })
}

export async function deleteFiles(target: HelperTarget, folder: FolderRef, path: string, recursive: boolean): Promise<DeleteFilesOutput> {
  return runJson('delete-files', { ...on(target), args: [...folderArgs(folder), '--path', path, `--recursive=${recursive}`] })
}

/** Removes a whole folder (`delete-files --path "" --recursive`, task and script deletion). Missing folders are fine. */
export async function deleteFolder(target: HelperTarget, folder: FolderRef): Promise<void> {
  try {
    await deleteFiles(target, folder, '', true)
  } catch (error) {
    if (!isHelperCode(error, 'notFound')) throw error
  }
}

/** Removes a whole task folder (task deletion). Missing folders are fine. */
export async function deleteTaskFolder(target: HelperTarget, task: string): Promise<void> {
  await deleteFolder(target, task)
}

/** A task scaffold renders a template's entry; a script scaffold renders the language's script scaffold (no template). */
export type ScaffoldInput =
  | { task: string; language: string; template: string; description?: string }
  | { script: string; language: string; description?: string }

export async function scaffold(target: HelperTarget, input: ScaffoldInput): Promise<{ workspace: WorkspaceSummary }> {
  const cfg = config()
  const folder = 'script' in input ? folderArgs({ script: input.script }) : folderArgs({ task: input.task })
  const template = 'script' in input ? [] : ['--template', input.template]
  return runJson('scaffold', {
    ...on(target),
    // The scaffold renders BaseImage from the image pair of this deployment (docs/tasks.md §12.1).
    env: { SCANTOR_IMAGE_PREFIX: cfg.imagePrefix, SCANTOR_IMAGE_TAG: cfg.imageTag },
    args: [
      ...folder,
      '--language',
      input.language,
      ...template,
      ...(input.description ? ['--description', input.description] : []),
      ...limitFlags(cfg, { workspace: true }),
    ],
  })
}

// ── staging: extract, git, commit, discard ──────────────────────────────────

/**
 * `extract`: unpacks an uploaded folder archive into a new staging directory and validates its manifest; `kind: 'script'`
 * expects `scantor-script.yaml` instead of `scantor.yaml` (`--kind script`).
 */
export async function extract(target: HelperTarget, stagingId: string, archive: Readable, options: { kind?: FolderKind } = {}): Promise<ExtractOutput> {
  return runJson('extract', {
    ...on(target),
    stdin: archive,
    args: [
      '--staging',
      stagingId,
      ...(options.kind === 'script' ? ['--kind', 'script'] : []),
      ...limitFlags(config(), { files: true, bytes: true, workspace: true, pack: true }),
    ],
  }, [], { kind: options.kind })
}

export interface GitHelperAccess {
  /** container environment: the git credential (GIT_CONFIG_*) and SCANTOR_CA_CERT */
  env: Record<string, string>
  /** secret values removed from every error message */
  secrets: string[]
}

export async function gitClone(
  target: HelperTarget,
  input: { url: string; ref: string; path: string; stagingId: string },
  access: GitHelperAccess,
): Promise<GitCloneOutput> {
  const cfg = config()
  return runJson(
    'git-clone',
    {
      ...on(target),
      network: 'egress',
      env: access.env,
      args: [
        '--url',
        input.url,
        '--ref',
        input.ref,
        '--path',
        input.path,
        '--staging',
        input.stagingId,
        ...(cfg.gitAllowPrivate ? ['--allow-private'] : []),
        ...limitFlags(cfg, { files: true, bytes: true, workspace: true }),
      ],
    },
    access.secrets,
  )
}

export async function gitPull(
  target: HelperTarget,
  input: { task: string; url: string; ref: string; path: string; baseCommit: string; stagingId: string },
  access: GitHelperAccess,
): Promise<GitPullOutput> {
  const cfg = config()
  return runJson(
    'git-pull',
    {
      ...on(target),
      network: 'egress',
      env: access.env,
      args: [
        '--task',
        input.task,
        '--url',
        input.url,
        '--ref',
        input.ref,
        '--path',
        input.path,
        '--base-commit',
        input.baseCommit,
        '--staging',
        input.stagingId,
        ...(cfg.gitAllowPrivate ? ['--allow-private'] : []),
        ...limitFlags(cfg, { files: true, bytes: true, workspace: true }),
      ],
    },
    access.secrets,
  )
}

/** `commit`: swaps a staged tree into the folder named by `task` or `script`, if its current hash is `expect`. */
export type CommitInput = { stagingId: string; expect: CommitExpectation; from?: string } & WorkspaceFolder

export async function commit(target: HelperTarget, input: CommitInput): Promise<CommitOutput> {
  return runJson('commit', {
    ...on(target),
    args: [
      '--staging',
      input.stagingId,
      ...(input.from && input.from !== '.' ? ['--from', input.from] : []),
      ...folderArgs(input),
      '--expect',
      input.expect,
      ...limitFlags(config(), { files: true, bytes: true, workspace: true }),
    ],
  })
}

/**
 * Removes a staging directory; failures are not fatal for the caller (helpers also expire staging after 1 h). Done
 * without a helper when the target is a group that is gone or being deleted: its purge removes the staging directories
 * with the group workspace, and `init` refuses to create that workspace again (GroupGoneError).
 */
export async function discard(target: HelperTarget, stagingId: string): Promise<void> {
  try {
    await runJson('discard', { ...on(target), args: ['--staging', stagingId] })
  } catch (error) {
    if (error instanceof GroupGoneError) return
    throw error
  }
}

// ── snapshots ───────────────────────────────────────────────────────────────

/** `snapshot --hash-only`: the current summary of a folder, or null when the folder does not exist. */
export async function snapshotHash(target: HelperTarget, folder: FolderRef): Promise<WorkspaceSummary | null> {
  try {
    return await runJson<WorkspaceSummary>('snapshot', {
      ...on(target),
      args: [...folderArgs(folder), '--hash-only', ...limitFlags(config(), { files: true, bytes: true, pack: true })],
    })
  } catch (error) {
    if (isHelperCode(error, 'notFound')) return null
    throw error
  }
}

/**
 * `snapshot`: streams the deterministic pack (tar.gz) of a folder into `sink` and returns the helper's summary
 * from its final stderr event. The sink is ended when the helper exits, also with an error exit code. When the helper
 * does not run or does not exit (no free slot, a timeout, a Docker error, `signal` aborted), the sink is destroyed
 * without an error, so its readers end with a premature close instead of waiting forever. Callers discard partial
 * output when this rejects.
 */
export async function snapshotStream(target: HelperTarget, folder: FolderRef, sink: Writable, signal?: AbortSignal): Promise<SnapshotSummary> {
  const op: HelperOp = 'snapshot'
  let result: HelperResult
  try {
    result = await executeHelper(
      op,
      { ...on(target), args: [...folderArgs(folder), ...limitFlags(config(), { files: true, bytes: true, pack: true })], signal },
      { stdout: sink },
    )
  } catch (error) {
    sink.destroy()
    throw error
  }
  const stderr = checkHelperResult(op, result)
  if (!stderr.summary) throw new HelperError(op, { code: 'internal', message: 'workspace snapshot reported no summary' }, null, result.stderr)
  return stderr.summary
}
