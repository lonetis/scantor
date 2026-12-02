defineRouteMeta({
  openAPI: {
    tags: ['script-files'],
    operationId: 'deleteScriptFile',
    summary: 'Delete a script file',
    description:
      'Deletes a file (or, with recursive=true, a folder) of a script folder (.scripts/<name>/ in the workspace of the script’s space). Deleting a symlink removes the link only. Returns the deleted paths and the new folder hash. The script root cannot be deleted this way; use deleteScript. 409 invalidState while the script is being moved.',
    'x-scantor-scope': 'owner',
    'x-mcp': true,
    parameters: [
      { name: 'script', in: 'path', required: true, description: 'Script id, <group>/<name> for a script of one of your groups (send / as %2F), or the name of a script in your personal space.', schema: { type: 'string', maxLength: 129 } },
      { name: 'path', in: 'query', required: true, description: 'Path relative to the script root.', schema: { type: 'string', minLength: 1, maxLength: 1024 } },
      { name: 'recursive', in: 'query', required: false, description: 'Allow deleting a non-empty folder.', schema: { type: 'boolean', default: false } },
    ],
    responses: {
      200: {
        description: 'Deleted',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['deleted', 'workspace'],
              properties: {
                deleted: { type: 'array', items: { type: 'string' } },
                workspace: { type: 'object', required: ['packSha256'], properties: { packSha256: { type: 'string' } } },
              },
            },
          },
        },
      },
      404: { description: 'No such script or path', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: { description: 'The script is being moved', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      422: { description: 'Invalid path', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { deleteScriptFileQuery, scriptParams } from '#shared/schemas/scripts'
import { deleteScriptFile } from '../../../../services/scripts/files'
import { requireUser, resolveScript } from '../../../../utils/authz'
import { validateParams, validateQuery } from '../../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { script } = validateParams(event, scriptParams)
  const query = validateQuery(event, deleteScriptFileQuery)
  return deleteScriptFile(await resolveScript(principal, script), principal.user.id, query)
})
