import type { CreateEditorSessionBody } from '#shared/schemas/editor'
import type { GroupRef } from '#shared/types/groups'
import { formatQualifiedName, parseQualifiedName } from '#shared/utils/slug'
import type { EditorDoc } from '../../types/documents'
import { resolveGroup, resolveScript, resolveTask } from '../../utils/authz'
import { apiError } from '../../utils/errors'
import type { UserPrincipal } from '../../utils/principal'
import type { FolderKind } from '../helpers/types'
import { GROUPS_ROOT, WORKSPACE_ROOT } from './sessions'

// The folder the editor opens after the handoff (docs/editor.md §8.3, docs/scripts.md): `open` names a task,
// `openScript` a script, by name: a bare name in the caller's personal space, `<group>/<name>` (or the name plus
// `group`) in one of the caller's groups. Both are looked up by MEMBERSHIP only, never by id and never with admin power
// (the editor mounts only the caller's personal workspace and the workspaces of the caller's groups), and the folder is
// built from the stored name, never taken from input. A group that the running editor does not mount yet (the caller
// joined it after the start) is 409 invalidState with `details.restartRequired`.

/** The directory of script folders inside a workspace (hidden from the task list, visible in the editor). */
export const SCRIPTS_DIR = '.scripts'

/**
 * The workspace-relative folder of a task (`<name>`) or a script (`.scripts/<name>`): the one TS twin of the Go
 * helpers' (kind, name) → folder mapping. Names are slugs, so the result never contains `..` or a leading `/`.
 */
export function workspaceFolderPath(kind: FolderKind, name: string): string {
  return kind === 'script' ? `${SCRIPTS_DIR}/${name}` : name
}

/**
 * The absolute folder of a task or script inside the editor: below /home/coder/workspace for the personal space, below
 * /home/coder/groups/<groupName> for a group space (group names are slugs, like task names).
 */
export function editorFolderPath(groupName: string | null, kind: FolderKind, name: string): string {
  const folder = workspaceFolderPath(kind, name)
  return groupName === null ? `${WORKSPACE_ROOT}/${folder}` : `${GROUPS_ROOT}/${groupName}/${folder}`
}

/** The folder of a session request: its absolute path in the editor and the group whose workspace holds it. */
export interface EditorFolder {
  folder: string
  group: GroupRef | null
}

/**
 * The folder to open for a session request, or null for the workspace root. 404 for an unknown name, for a group the
 * caller is not a member of (admins included) and for a group that is being deleted.
 */
export async function resolveEditorFolder(principal: UserPrincipal, body: CreateEditorSessionBody): Promise<EditorFolder | null> {
  const kind: FolderKind | null = body.openScript !== undefined ? 'script' : body.open !== undefined ? 'task' : null
  if (kind === null) return null
  const parsed = parseQualifiedName((kind === 'script' ? body.openScript : body.open)!)
  if (!parsed) throw apiError('notFound', `${kind} not found`)
  // A member's view of the caller: admin power never reaches into a workspace the editor does not mount.
  const member: UserPrincipal = { ...principal, isAdmin: false }
  const groupRef = parsed.group ?? body.group
  let group: GroupRef | null = null
  if (groupRef !== undefined) {
    const doc = await resolveGroup(member, groupRef)
    group = { id: doc._id, name: doc.name }
  }
  // Schema-checked names (never uuid-shaped), so the resolvers look them up by name in exactly that space.
  const ref = formatQualifiedName(group?.name ?? null, parsed.name)
  const doc = kind === 'script' ? await resolveScript(member, ref) : await resolveTask(member, ref)
  return { folder: editorFolderPath(group?.name ?? null, kind, doc.name), group }
}

/**
 * 409 invalidState `{state, restartRequired: true, group}` when the folder lies in a group workspace that the starting or running
 * editor does not mount (mounts are fixed at the start). A start that has not read the memberships yet mounts every
 * current group, so it passes.
 */
export function assertFolderMounted(editor: Pick<EditorDoc, 'state' | 'groups'>, target: EditorFolder | null): void {
  if (!target?.group || editor.groups === undefined) return
  if (editor.state !== 'starting' && editor.state !== 'running') return
  if (editor.groups.some((group) => group.id === target.group!.id)) return
  throw apiError('invalidState', `the editor started before you joined group ${target.group.name}; restart the editor to open its folders`, {
    state: editor.state,
    restartRequired: true,
    group: { id: target.group.id, name: target.group.name },
  })
}
