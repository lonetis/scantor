import type { Readable, Writable } from 'node:stream'
import type { WorkspaceSpace } from './space'

// Workspace helper operations (docs/editor.md §9.4) and the shapes of their stdout documents.

export const HELPER_OPS = [
  'prepare',
  'init',
  'purge',
  'move',
  'list',
  'read',
  'write-files',
  'delete-files',
  'scaffold',
  'extract',
  'git-clone',
  'git-pull',
  'commit',
  'discard',
  'snapshot',
] as const
export type HelperOp = (typeof HELPER_OPS)[number]

/**
 * Operations that hold the space's exclusive lock; every other operation holds it shared (docs/editor.md §9.8). `move`
 * holds the exclusive locks of both spaces, taken in sorted key order.
 */
export const EXCLUSIVE_OPS: ReadonlySet<HelperOp> = new Set(['write-files', 'delete-files', 'commit', 'scaffold', 'init', 'purge', 'move'])

/**
 * Operations that mount whole volumes instead of one space's subpath: `prepare` gives the volume roots to the helper
 * user, `init` and `purge` create or remove one space's directories, `move` renames a folder between two spaces.
 */
export const VOLUME_OPS: ReadonlySet<HelperOp> = new Set(['prepare', 'init', 'purge', 'move'])

/** The only operation that runs as root (with CHOWN and FOWNER): `prepare`, once per process (docs/editor.md §9.4). */
export const ROOT_OPS: ReadonlySet<HelperOp> = new Set(['prepare'])

/** Operations that run on `scantor-egress` instead of network `none`. */
export const GIT_OPS: ReadonlySet<HelperOp> = new Set(['git-clone', 'git-pull'])

export type HelperNetwork = 'none' | 'egress'

/**
 * Which volume a helper mounts: the space's workspace subpath (`<userId>` or `groups/<groupId>`), nothing
 * (`--archive`), both whole volumes (`prepare`, and `init`/`purge` of a user), or only the whole workspaces volume
 * (`move`, and `init`/`purge` of a group).
 */
export type HelperMount = 'space' | 'none' | 'volumes' | 'workspacesVolume'

export interface HelperRunOptions {
  /**
   * The space whose workspace the operation acts on: its subpath is mounted, and its key selects the read/write lock
   * and the init cache. Absent only for operations that mount no workspace (`--archive` reads, `prepare`).
   */
  space?: WorkspaceSpace
  /** the acting user: SCANTOR_HELPER_CONCURRENCY_PER_USER slots are per actor (system work: per space) */
  actorId?: string
  /** arguments after `scantor workspace <op>` */
  args?: string[]
  /** operation input (closed at once when absent) */
  stdin?: Readable | Buffer
  network?: HelperNetwork
  /** extra container environment (git credentials, SCANTOR_CA_CERT); never logged */
  env?: Record<string, string>
  /** gives up waiting for a slot and kills a running helper when it aborts (rejecting with its reason) */
  signal?: AbortSignal
}

export interface HelperResult {
  stdout: Buffer
  stderr: string
  exitCode: number
}

/** Where stdout goes for operations that stream their output (`snapshot` without `--hash-only`). */
export interface HelperStreamOptions {
  stdout: Writable
}

/**
 * The kinds of workspace folders (docs/editor.md §9.4): a task folder is `<name>`, a script folder `.scripts/<name>`.
 * The Go helpers map (kind, name) to the folder; the orchestrator only names it.
 */
export const FOLDER_KINDS = ['task', 'script'] as const
export type FolderKind = (typeof FOLDER_KINDS)[number]

/** A workspace folder named like the helper flags `--task <name>` and `--script <name>`. */
export type WorkspaceFolder = { task: string; script?: never } | { script: string; task?: never }

/** A task name (the original argument of every folder operation) or a WorkspaceFolder. */
export type FolderRef = string | WorkspaceFolder

/** `{packSha256, fileCount, bytes}` of a task or script folder, computed by the same pack code as `scantor task pack`. */
export interface WorkspaceSummary {
  packSha256: string
  fileCount: number
  bytes: number
}

/** The final stderr event of `snapshot`. */
export interface SnapshotSummary extends WorkspaceSummary {
  packBytes: number
}

export interface HelperErrorPayload {
  code: string
  message: string
  path?: string
  details?: Record<string, unknown>
}

export interface FileEntry {
  path: string
  type: 'file' | 'dir' | 'symlink'
  size: number
  mode: number
}

export interface ListOutput {
  entries: FileEntry[]
  truncated: boolean
}

export interface ReadOutput {
  path: string
  size: number
  sha256: string
  encoding: 'utf8' | 'base64'
  content: string
  truncated: boolean
}

export interface WriteFilesOutput {
  written: string[]
  workspace: WorkspaceSummary
}

export interface DeleteFilesOutput {
  deleted: string[]
  workspace: WorkspaceSummary | null
}

export interface ExtractOutput {
  staging: string
  manifest: Record<string, unknown> & { name: string; language: string; description?: string }
  summary: WorkspaceSummary
}

/** A BuildError-shaped validation error reported for a candidate manifest. */
export interface CandidateError {
  phase?: string
  file?: string
  line?: number
  column?: number
  message: string
}

export interface GitCandidate {
  path: string
  name: string
  language: string
  valid: boolean
  errors: CandidateError[]
  /** the first problem that is not about the manifest (an archive rule or cap), as a helper error; null otherwise */
  rejection: HelperErrorPayload | null
  summary: WorkspaceSummary | null
}

export interface GitCloneOutput {
  commit: string
  candidates: GitCandidate[]
}

export interface GitPullOutput {
  commit: string
  previousCommit: string
  fastForward: boolean
  changed: boolean
  candidate: GitCandidate
  current: WorkspaceSummary | null
}

/** `commit` names the folder it wrote like its flag: `task` for `--task`, `script` for `--script`. */
export interface CommitOutput {
  task?: string
  script?: string
  changed: boolean
  previousPackSha256: string | null
  workspace: WorkspaceSummary
}

/** `--expect` of `commit`: the current workspace hash the caller decided on, `absent` or `any`. */
export type CommitExpectation = string
