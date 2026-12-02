defineRouteMeta({
  openAPI: {
    tags: ['tasks'],
    operationId: 'getTask',
    summary: 'Get a task',
    description:
      'Returns one task by id, name or <group>/<name>: its space (group), language, source (scaffold, upload or git), the cached workspace status (dirty = unpublished changes), revision count, latest revision and latest ready revision. Use getTaskWorkspace for a freshly computed workspace hash.',
    'x-scantor-scope': 'owner',
    'x-mcp': true,
    parameters: [
      {
        name: 'task',
        in: 'path',
        required: true,
        description: 'Task id, one of your task names, or <group>/<name> for a task of one of your groups (send the / as %2F).',
        schema: { type: 'string', maxLength: 129 },
      },
    ],
    responses: {
      200: { description: 'The task', content: { 'application/json': { schema: { $ref: '#/components/schemas/Task' } } } },
      404: { description: 'No such task', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { taskParams } from '#shared/schemas/tasks'
import { apiTask } from '../../../services/tasks/mappers'
import { requireUser, resolveTask } from '../../../utils/authz'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { task } = validateParams(event, taskParams)
  return apiTask(await resolveTask(principal, task))
})
