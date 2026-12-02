defineRouteMeta({
  openAPI: {
    tags: ['groups'],
    operationId: 'createGroup',
    summary: 'Create a group',
    description:
      'Admin only. Creates a group whose members share a group space. name follows the task-name rules and never changes. memberIds must be existing users that are not being deleted (404 for an unknown user). canRunPrivileged defaults to false and maxWorkers (the cap on the group space’s active workers, 0 = unlimited) to the deployment default. 409 alreadyExists for a taken name.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['name'],
            properties: {
              name: { type: 'string', pattern: '^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$' },
              description: { type: ['string', 'null'], minLength: 1, maxLength: 500 },
              memberIds: { type: 'array', maxItems: 500, items: { type: 'string', format: 'uuid' } },
              canRunPrivileged: { type: 'boolean', default: false },
              maxWorkers: { type: 'integer', minimum: 0, maximum: 100000, description: '0 = unlimited' },
            },
          },
        },
      },
    },
    responses: {
      201: { description: 'The created group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Group' } } } },
      400: { description: 'Invalid input', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'Unknown member', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'Name taken, a member is being deleted or already in the maximum number of groups',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  },
})

import { defineEventHandler, setResponseStatus } from 'h3'
import { createGroupBody } from '#shared/schemas/groups'
import { createGroup } from '../../services/groups'
import { requireAdmin } from '../../utils/authz'
import { validateBody } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireAdmin(event)
  const group = await createGroup(principal, await validateBody(event, createGroupBody))
  setResponseStatus(event, 201)
  return group
})
