defineRouteMeta({
  openAPI: {
    tags: ['tasks'],
    operationId: 'moveTask',
    summary: 'Move a task to another space',
    description:
      'Moves a task into one of your groups (group: a group id or name) or into your personal space (group: null), with its workspace folder, revisions, test runs and bundles. Members of the old space lose access, members of the new one gain it; the task keeps its id, name and creator (userId). Scans of the task stay in their spaces. A task that is already there is returned unchanged. 404 for an unknown task or a group you are not a member of; 409 alreadyExists when the name is taken in the target space or a folder of that name exists in its workspace; 409 invalidState while the task is being moved; 413 payloadTooLarge when the folder does not fit into the target workspace; 422 invalidPath when the folder is a symlink or not a directory in either workspace; 429 tooManyRequests while too many of your workspace operations run. A move that fails for another reason (5xx) stays in progress until the server finishes it or rolls it back, at the latest after the helper timeout plus a few minutes.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    'x-destructive': true,
    parameters: [
      {
        name: 'task',
        in: 'path',
        required: true,
        description: 'Task id, one of your task names, or <group>/<name> for a task of one of your groups (send the / as %2F).',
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
              group: { type: ['string', 'null'], maxLength: 64, description: 'the target group (id or name), or null for your personal space' },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'The moved task', content: { 'application/json': { schema: { $ref: '#/components/schemas/Task' } } } },
      400: { description: 'Invalid input', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such task or group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'Name or folder taken in the target space, or the task is being moved',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      413: {
        description: 'The folder does not fit into the target workspace',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      422: {
        description: 'The task folder is a symlink or not a directory in the source or target workspace (invalidPath)',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      429: { description: 'Too many concurrent workspace operations', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { moveBody } from '#shared/schemas/groups'
import { taskParams } from '#shared/schemas/tasks'
import { apiTask } from '../../../services/tasks/mappers'
import { moveTask } from '../../../services/tasks/move'
import { requireUser, resolveTask } from '../../../utils/authz'
import { validateBody, validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { task } = validateParams(event, taskParams)
  const resolved = await resolveTask(principal, task)
  const body = await validateBody(event, moveBody)
  return apiTask(await moveTask(principal, resolved, body.group))
})
