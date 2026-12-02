defineRouteMeta({
  openAPI: {
    tags: ['scripts'],
    operationId: 'moveScript',
    summary: 'Move a script to another space',
    description:
      'Moves a script into one of your groups (group: a group id or name) or into your own personal space (group: null); members of the old space lose access, members of the new one gain it. The script keeps its id, name and creator; its folder .scripts/<name>/ moves into the workspace of the new space and all its runs (with results, outputs and logs) follow it. New runs then read only scans of the new space. Moving into the space the script is already in returns it unchanged. 409 alreadyExists when the target space already has a script or a folder of that name; 409 invalidState while a run of the script is active (cancel it or wait) or the script is being moved or deleted; 404 for a group that is not one of yours; 413 payloadTooLarge when the folder does not fit into the target workspace; 422 invalidPath when the folder or .scripts is a symlink or not a directory in either workspace; 429 tooManyRequests while too many of your workspace operations run. A move that fails for another reason (5xx) stays in progress until the server finishes it or rolls it back, at the latest after the helper timeout plus a few minutes.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    'x-destructive': true,
    parameters: [
      {
        name: 'script',
        in: 'path',
        required: true,
        description: 'Script id, <group>/<name> for a script of one of your groups (send / as %2F), or the name of a script in your personal space.',
        schema: { type: 'string', maxLength: 129 },
      },
    ],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['group'],
            properties: {
              group: { type: ['string', 'null'], maxLength: 64, description: 'the target group (id or name); null: your personal space' },
            },
          },
        },
      },
    },
    responses: {
      200: {
        description: 'The script in its new space, with recentRuns',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Script' } } },
      },
      400: { description: 'Invalid input', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such script, or no such group of yours', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'The name or folder is taken in the target space, a run is active, or the script is being moved',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      413: { description: 'The target workspace is full', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      422: {
        description: 'The script folder or .scripts is a symlink or not a directory in the source or target workspace (invalidPath)',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      429: { description: 'Too many concurrent workspace operations', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { moveBody } from '#shared/schemas/groups'
import { scriptParams } from '#shared/schemas/scripts'
import { scriptRepresentation } from '../../../services/scripts'
import { moveScript } from '../../../services/scripts/move'
import { requireUser, resolveScript } from '../../../utils/authz'
import { validateBody, validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { script } = validateParams(event, scriptParams)
  const resolved = await resolveScript(principal, script)
  const body = await validateBody(event, moveBody)
  return scriptRepresentation(await moveScript(principal, resolved, body.group))
})
