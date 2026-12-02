import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import type { ScriptDoc } from '../../types/documents'
import { resolveTargetSpace, type TargetSpace } from '../../utils/authz'
import { ByteCap } from '../../utils/byte-cap'
import { apiError } from '../../utils/errors'
import { useLogger } from '../../utils/logger'
import type { UserPrincipal } from '../../utils/principal'
import { commit, discard, extract, snapshotHash } from '../helpers/ops'
import { type HelperTarget, helperTarget } from '../helpers/space'
import type { ExtractOutput, WorkspaceSummary } from '../helpers/types'
import { StallGuard, stalledError, TASK_UPLOAD_CONTENT_TYPES, tooLarge, UPLOAD_IDLE_MS } from '../tasks/upload'
import { assertScriptGroupLive } from '.'
import {
  applyScriptWorkspaceSummary,
  assertScriptNotMoving,
  findScriptByName,
  insertScript,
  isScriptLanguage,
  isScriptMovingOut,
  newScriptDoc,
  removeUnusedScript,
  SCRIPT_MANIFEST_FILE,
} from './store'

// Script upload (`uploadScript`, `scantor scripts push`; docs/api.md tag `scripts`, docs/scripts.md): the target space is
// `?group` (a group the caller is a member of, admins any group) or the caller's personal space; the tar.gz streams into
// helper `extract --kind script` of that space's workspace (which validates scantor-script.yaml), the manifest name
// selects or creates the script of that space, the orchestrator decides on conflicts from the current workspace hash,
// helper `commit --script --expect <hash>` replaces the folder atomically (a concurrent edit still fails), and
// `lastSyncSha256` becomes the uploaded hash. A script that is being moved is refused (409 invalidState), and a new
// script never takes over the folder of a script of that name that is being moved out of the space (409 invalidState
// while the folder is still there, also with force). The stall guard, byte cap and their errors are the task upload's
// (../tasks/upload.ts).

export interface ScriptUploadInput {
  body: Readable
  /** cap of the compressed stream (SCANTOR_TASK_MAX_PACK_BYTES) */
  maxBytes: number
  /** test seam: UPLOAD_IDLE_MS */
  idleMs?: number
  force: boolean
  /** the target space: a group id or name; omitted = the caller's personal space */
  group?: string
}

export interface ScriptUploadOutcome {
  script: ScriptDoc
  created: boolean
}

export function assertScriptUploadContentType(header: string | undefined): void {
  const type = (header ?? '').split(';')[0]!.trim().toLowerCase()
  if (!(TASK_UPLOAD_CONTENT_TYPES as readonly string[]).includes(type)) {
    throw apiError('unsupportedMediaType', 'the script upload body must be application/gzip (a tar.gz of the script folder)')
  }
}

/**
 * The conflict rule of a script upload (scripts have no revisions): no conflict when the folder is absent, or its
 * current hash equals the uploaded hash or `workspace.lastSyncSha256` (the folder is unchanged since the last upload).
 * Anything else means the folder has changes that exist only there (editor or file-route writes, or the scaffold).
 */
export function scriptUploadConflicts(current: WorkspaceSummary | null, uploadedSha256: string, script: Pick<ScriptDoc, 'workspace'>): boolean {
  if (!current) return false
  const hash = current.packSha256
  if (hash === uploadedSha256) return false
  if (script.workspace.lastSyncSha256 !== null && hash === script.workspace.lastSyncSha256) return false
  return true
}

/**
 * The `--expect` of the commit: anything with force, else the hash the decision was made on. A new script of a personal
 * space takes any folder (a folder without a script document is left by a crashed request); a new script of a group
 * space expects no folder, so an untracked folder another member created is never overwritten (409 workspaceDirty
 * unless force). A new script whose name a script being moved out of the space still holds (`movingOut`) expects no
 * folder even with force: until the move renamed it, the folder is that script's, and replacing it would lose the moved
 * script's code and move the upload into the other space.
 */
export function scriptCommitExpectation(
  current: WorkspaceSummary | null,
  options: { created: boolean; force: boolean; group: boolean; movingOut: boolean },
): string {
  if (options.created && options.movingOut) return 'absent'
  if (options.force) return 'any'
  if (options.created) return options.group ? 'absent' : 'any'
  return current?.packSha256 ?? 'absent'
}

function movingOutError(name: string) {
  return apiError('invalidState', `a script named ${name} is being moved out of this space; retry when the move finished`, {
    state: 'moving',
    allowed: ['idle'],
  })
}

async function discardQuietly(target: HelperTarget, stagingId: string): Promise<void> {
  await discard(target, stagingId).catch((error: unknown) => useLogger('scripts').warn('discarding a staging directory failed', { stagingId, err: error }))
}

function unsupportedLanguage(language: string) {
  return apiError('manifestInvalid', `scripts cannot be written in ${language}`, {
    errors: [{ phase: 'static', file: SCRIPT_MANIFEST_FILE, message: `language "${language}" does not support scripts` }],
  })
}

/** An existing script of the target space that an upload may replace: not being deleted, not being moved. */
function usableScript(script: ScriptDoc): ScriptDoc {
  if (script.deletingAt) throw apiError('alreadyExists', `script ${script.name} is being deleted; retry when the deletion finished`)
  assertScriptNotMoving(script)
  return script
}

/** Finds the target space's script by manifest name or creates it there (`source.kind = upload`). */
async function scriptForManifest(
  principal: UserPrincipal,
  target: TargetSpace,
  manifest: ExtractOutput['manifest'],
): Promise<{ script: ScriptDoc; created: boolean }> {
  // extract --kind script already checked the language (rule S3); this keeps a stale helper from creating a script
  // the platform cannot build.
  if (!isScriptLanguage(manifest.language)) throw unsupportedLanguage(manifest.language)
  const existing = await findScriptByName(target.spaceId, manifest.name)
  if (existing) return { script: usableScript(existing), created: false }
  let script: ScriptDoc
  try {
    script = await insertScript(
      newScriptDoc({
        userId: principal.user.id,
        spaceId: target.spaceId,
        groupId: target.groupId,
        name: manifest.name,
        language: manifest.language,
        description: typeof manifest.description === 'string' ? manifest.description : null,
        source: { kind: 'upload' },
      }),
      target.group?.name ?? null,
    )
  } catch (error) {
    // A concurrent upload created it first: continue with that script.
    const raced = (error as { code?: unknown }).code === 'alreadyExists' ? await findScriptByName(target.spaceId, manifest.name) : null
    if (raced) return { script: usableScript(raced), created: false }
    throw error
  }
  await assertScriptGroupLive(script)
  return { script, created: true }
}

export async function uploadScript(principal: UserPrincipal, input: ScriptUploadInput): Promise<ScriptUploadOutcome> {
  // The target space first: a group the caller cannot use is 404 before a byte is read.
  const space = await resolveTargetSpace(principal, input.group)
  const workspace = helperTarget(space, principal.user.id)
  const stagingId = randomUUID()
  const idleMs = input.idleMs ?? UPLOAD_IDLE_MS
  const cap: ByteCap = new ByteCap(input.maxBytes, () => guard.touch())
  const guard = new StallGuard(input.body, cap, idleMs)
  input.body.on('error', (error) => cap.destroy(error))
  let extracted: ExtractOutput
  try {
    extracted = await extract(workspace, stagingId, input.body.pipe(cap), { kind: 'script' })
  } catch (error) {
    await discardQuietly(workspace, stagingId)
    throw cap.exceeded ? tooLarge(cap) : guard.stalled ? stalledError(idleMs) : error
  } finally {
    guard.stop()
  }
  if (cap.exceeded || guard.stalled) {
    await discardQuietly(workspace, stagingId)
    throw cap.exceeded ? tooLarge(cap) : stalledError(idleMs)
  }
  let committed = false
  try {
    const { script, created } = await scriptForManifest(principal, space, extracted.manifest)
    // A new script never checks the current folder: in a personal space a folder without a script document (a crashed
    // request) carries nothing worth keeping; in a group space the commit expects no folder (scriptCommitExpectation).
    const current = created ? null : await snapshotHash(workspace, { script: script.name })
    if (!created && !input.force && scriptUploadConflicts(current, extracted.summary.packSha256, script)) {
      throw apiError('workspaceDirty', `the folder of script ${script.name} has changes that were never uploaded; retry with force=true to replace them`, {
        current: current?.packSha256 ?? null,
        uploaded: extracted.summary.packSha256,
      })
    }
    // Checked after the insert: the name became free in this space only once a script holding it left the space, so the
    // marker of a move that has not finished yet is visible now.
    const movingOut = created && (await isScriptMovingOut(space.spaceId, script.name))
    const expect = scriptCommitExpectation(current, { created, force: input.force, group: space.groupId !== null, movingOut })
    let result: Awaited<ReturnType<typeof commit>>
    try {
      result = await commit(workspace, { stagingId, script: script.name, expect })
    } catch (error) {
      if (created) await removeUnusedScript(script._id)
      const dirty = (error as { code?: unknown }).code === 'workspaceDirty'
      if (dirty && movingOut) throw movingOutError(script.name)
      if (dirty && created && expect === 'absent') {
        throw apiError(
          'workspaceDirty',
          `the group workspace already holds a folder .scripts/${script.name} that no script uploaded; retry with force=true to replace it`,
          {
            current: null,
            uploaded: extracted.summary.packSha256,
          },
        )
      }
      throw error
    }
    committed = true
    // The manifest is the source of the language and description of a script (there is no publish that copies them).
    const description = typeof extracted.manifest.description === 'string' ? extracted.manifest.description : null
    const updated = await applyScriptWorkspaceSummary(script._id, result.workspace, {
      lastSyncSha256: result.workspace.packSha256,
      extra: { language: extracted.manifest.language, description },
    })
    return { script: updated ?? script, created }
  } finally {
    if (!committed) await discardQuietly(workspace, stagingId)
  }
}
