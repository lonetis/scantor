import { z } from 'zod'
import { TOOL_TARGETS } from '../utils/enums'
import { QUALIFIED_NAME_SEPARATOR, taskNameProblem } from '../utils/slug'
import { groupRefSchema } from './groups'

// Request schemas of the editor and tools routes (docs/api.md §4.18; zod, strict objects, docs/api.md §1.5).

/** Longest qualified folder name: `<group>/<name>`, both at most 64 characters. */
export const EDITOR_FOLDER_MAX_LENGTH = 129

/**
 * A task or script name (slug, not reserved, not uuid-shaped; scripts follow the task name rules) that selects the
 * folder the editor opens, optionally qualified with a group name (`team-a/echo`). A name, never an id or a path: the
 * editor shows only the caller's personal workspace and the workspaces of the caller's groups.
 */
const folderName = (what: 'task' | 'script') =>
  z
    .string()
    .max(EDITOR_FOLDER_MAX_LENGTH)
    .superRefine((value, ctx) => {
      const separator = value.indexOf(QUALIFIED_NAME_SEPARATOR)
      const group = separator < 0 ? null : value.slice(0, separator)
      const name = separator < 0 ? value : value.slice(separator + 1)
      const groupProblem = group === null ? null : taskNameProblem(group)
      if (groupProblem) ctx.addIssue({ code: 'custom', message: `group name ${groupProblem}` })
      const problem = taskNameProblem(name)
      if (problem) ctx.addIssue({ code: 'custom', message: `${what} name ${problem}` })
    })

/**
 * `POST /api/editor/session` (`createEditorSession`): `open` (a task) and `openScript` (a script) exclude each other;
 * `group` (a group id or name) selects the group space of either and cannot be combined with a qualified name.
 */
export const createEditorSessionBody = z
  .strictObject({
    open: folderName('task').optional(),
    openScript: folderName('script').optional(),
    group: groupRefSchema.optional(),
  })
  .superRefine((body, ctx) => {
    if (body.open !== undefined && body.openScript !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['openScript'], message: 'open and openScript cannot be combined' })
    }
    if (body.group === undefined) return
    const folder = body.open ?? body.openScript
    if (folder === undefined) {
      ctx.addIssue({ code: 'custom', path: ['group'], message: 'group needs open or openScript' })
    } else if (folder.includes(QUALIFIED_NAME_SEPARATOR)) {
      ctx.addIssue({ code: 'custom', path: ['group'], message: 'group cannot be combined with a qualified name (<group>/<name>)' })
    }
  })
export type CreateEditorSessionBody = z.infer<typeof createEditorSessionBody>

/** `GET /api/tools/session?target=` (`createToolsSession`). */
export const toolsSessionQuery = z.strictObject({
  target: z.enum(TOOL_TARGETS),
})
export type ToolsSessionQuery = z.infer<typeof toolsSessionQuery>
