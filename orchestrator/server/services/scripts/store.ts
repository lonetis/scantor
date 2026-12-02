import { randomUUID } from 'node:crypto'
import type { ScriptSourceKind } from '#shared/utils/enums'
import type { ScriptDoc } from '../../types/documents'
import { type ApiError, apiError } from '../../utils/errors'
import { useCollections } from '../../utils/mongo'
import { scriptLanguageNames } from '../catalog/languages'
import type { WorkspaceSummary } from '../helpers/types'

// Persistence of `scripts` (docs/data-model.md, docs/scripts.md): creation with the unique (spaceId, name) index (names
// are unique per space: a user's personal space or a group) and the workspace cache every helper summary refreshes.
// Scripts have no revisions; `latestRun` and `describe` are written by the script-run lifecycle.

/** The manifest file of a script folder (the task manifest is scantor.yaml). */
export const SCRIPT_MANIFEST_FILE = 'scantor-script.yaml'

export interface NewScriptInput {
  /** the creator */
  userId: string
  /** the space: the user id of a personal space or the group id */
  spaceId: string
  /** spaceId for a group space, else null */
  groupId: string | null
  name: string
  language: string
  description?: string | null
  source: { kind: ScriptSourceKind }
}

export function newScriptDoc(input: NewScriptInput, now = new Date()): ScriptDoc {
  return {
    _id: randomUUID(),
    userId: input.userId,
    spaceId: input.spaceId,
    groupId: input.groupId,
    name: input.name,
    language: input.language,
    description: input.description ?? null,
    source: input.source,
    workspace: { packSha256: null, fileCount: 0, bytes: 0, checkedAt: null, lastSyncSha256: null },
    describe: null,
    latestRun: null,
    deletingAt: null,
    moving: null,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * The language of a script created without a manifest (createScript): the first language of languages.json with a
 * `script` object. The table, not the code, decides which languages scripts support.
 */
export function defaultScriptLanguage(): string {
  const [language] = scriptLanguageNames()
  if (!language) throw apiError('internal', 'no language of schemas/languages.json supports scripts')
  return language
}

export function isScriptLanguage(language: string): boolean {
  return scriptLanguageNames().includes(language)
}

export function isDuplicateKey(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000
}

/**
 * 409 invalidState while a move of the script is in progress (moveScript): starts, uploads, file writes, deletion
 * and further moves wait until the move finished (or the scripts GC settled a stale one).
 */
export function assertScriptNotMoving(script: Pick<ScriptDoc, 'name' | 'moving'>): void {
  if (script.moving) {
    throw apiError('invalidState', `script ${script.name} is being moved; retry when the move finished`, { state: 'moving', allowed: ['idle'] })
  }
}

/** The 409 of a name taken in a space; `groupName` names the group of a group space. */
export function scriptNameTaken(name: string, groupName: string | null): ApiError {
  return apiError('alreadyExists', groupName ? `a script named ${name} already exists in group ${groupName}` : `a script named ${name} already exists`)
}

/**
 * Inserts a script; a name taken in its space (also by a script being deleted or moved there) is 409 alreadyExists.
 * `groupName` names the group of a group space in that message.
 */
export async function insertScript(doc: ScriptDoc, groupName: string | null = null): Promise<ScriptDoc> {
  try {
    await useCollections().scripts.insertOne(doc)
    return doc
  } catch (error) {
    if (isDuplicateKey(error)) throw scriptNameTaken(doc.name, groupName)
    throw error
  }
}

/** The script of a space by name, including scripts being deleted or moved (callers decide how to treat those). */
export async function findScriptByName(spaceId: string, name: string): Promise<ScriptDoc | null> {
  return useCollections().scripts.findOne({ spaceId, name })
}

/**
 * True while a script named `name` is being moved out of the space (its document already lives in the target space,
 * its folder `.scripts/<name>/` may not have moved yet): a new script of that name must not take over the folder
 * (services/scripts/move.ts).
 */
export async function isScriptMovingOut(spaceId: string, name: string): Promise<boolean> {
  return (await useCollections().scripts.findOne({ 'moving.from.spaceId': spaceId, name, moving: { $ne: null } }, { projection: { _id: 1 } })) !== null
}

export async function loadScript(scriptId: string): Promise<ScriptDoc | null> {
  return useCollections().scripts.findOne({ _id: scriptId })
}

/**
 * Removes a script document that never became usable (its scaffold or first commit failed). The `latestRun: null`
 * guard keeps a script that a run already started on.
 */
export async function removeUnusedScript(scriptId: string): Promise<void> {
  await useCollections().scripts.deleteOne({ _id: scriptId, latestRun: null })
}

/**
 * Copies a helper summary into the workspace cache (null = the script folder does not exist). Upload also sets
 * `lastSyncSha256`; editor and file-route writes never do.
 */
export async function applyScriptWorkspaceSummary(
  scriptId: string,
  summary: WorkspaceSummary | null,
  options: { lastSyncSha256?: string | null; extra?: Record<string, unknown> } = {},
): Promise<ScriptDoc | null> {
  const now = new Date()
  const set: Record<string, unknown> = {
    'workspace.packSha256': summary?.packSha256 ?? null,
    'workspace.fileCount': summary?.fileCount ?? 0,
    'workspace.bytes': summary?.bytes ?? 0,
    'workspace.checkedAt': now,
    updatedAt: now,
    ...options.extra,
  }
  if (options.lastSyncSha256 !== undefined) set['workspace.lastSyncSha256'] = options.lastSyncSha256
  return useCollections().scripts.findOneAndUpdate({ _id: scriptId }, { $set: set }, { returnDocument: 'after' })
}
