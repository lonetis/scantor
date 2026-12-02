import { executeHelper } from './executor'
import { HELPER_OPS, type HelperOp, type HelperResult, type HelperRunOptions, type HelperStreamOptions } from './types'

// Workspace helpers (docs/editor.md §9): the only code that touches workspace content, always through throwaway
// `scantor workspace <op>` containers. Every workspace belongs to a space (./space): a user's personal workspace is the
// subpath `<userId>` of scantor-workspaces, a group workspace `groups/<groupId>`. Other areas use this entry point:
//
//   runHelper(op, {space, actorId, args, stdin, network, env})   raw run of one operation under the space's lock, a
//                                                                slot of the acting user and a global slot; check the
//                                                                outcome with ./protocol (`move`: ./ops moveFolder)
//   ensureSpaceDirs(space)                                       runs `init` once per space per process (the editor
//                                                                calls it for the user and each group before every
//                                                                start; docs/editor.md §9.8)
//   spaceOfDoc, spaceKey, spaceSubpath, helperTarget             the workspace of a document's space (./space)
//
// Typed operations (list, read, write-files, extract, git, commit, snapshot, move, purge, …) live in ./ops; each takes
// a HelperTarget (`helperTarget(doc, actorId)`) first.

export type { HelperOp, HelperResult, HelperRunOptions, HelperStreamOptions } from './types'
export { checkHelperResult, HelperError, isHelperCode, parseHelperStdout } from './protocol'
export { ensureSpaceDirs } from './ops'
export { groupSpace, type HelperTarget, helperTarget, personalSpace, spaceKey, spaceOfDoc, spaceSubpath, type WorkspaceSpace } from './space'

export function runHelper(op: HelperOp | string, opts: HelperRunOptions, stream?: HelperStreamOptions): Promise<HelperResult> {
  if (!(HELPER_OPS as readonly string[]).includes(op)) return Promise.reject(new Error(`unknown workspace helper operation ${op}`))
  return executeHelper(op as HelperOp, opts, stream)
}
