defineRouteMeta({
  openAPI: {
    tags: ['groups'],
    operationId: 'updateGroup',
    summary: 'Update a group',
    description:
      'Admin only. Changes the description, the privileged-task permission (canRunPrivileged) or the worker cap (maxWorkers, 0 = unlimited) of a group space. The name never changes. Returns the updated group.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    parameters: [{ name: 'group', in: 'path', required: true, schema: { type: 'string', maxLength: 64 }, description: 'group id or name' }],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            minProperties: 1,
            properties: {
              description: { type: ['string', 'null'], minLength: 1, maxLength: 500 },
              canRunPrivileged: { type: 'boolean' },
              maxWorkers: { type: 'integer', minimum: 0, maximum: 100000, description: '0 = unlimited' },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'The updated group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Group' } } } },
      400: { description: 'Invalid input', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { groupParams, updateGroupBody } from '#shared/schemas/groups'
import { updateGroup } from '../../../services/groups'
import { requireAdmin, resolveGroup } from '../../../utils/authz'
import { validateBody, validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireAdmin(event)
  const { group } = validateParams(event, groupParams)
  const resolved = await resolveGroup(principal, group)
  return updateGroup(principal, resolved, await validateBody(event, updateGroupBody))
})
