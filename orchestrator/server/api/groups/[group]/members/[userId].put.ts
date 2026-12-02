defineRouteMeta({
  openAPI: {
    tags: ['groups'],
    operationId: 'addGroupMember',
    summary: 'Add a group member',
    description:
      'Admin only. Adds a user to a group (idempotent); the user gets access to the group space with the next request. 404 for an unknown user or group; 409 invalidState while the user is being deleted, when the group has 500 members or when the user is already in 100 groups (concurrent adds that would pass that limit are undone). A running editor shows the new group only after a restart. Returns the group.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    parameters: [
      { name: 'group', in: 'path', required: true, schema: { type: 'string', maxLength: 64 }, description: 'group id or name' },
      { name: 'userId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
    ],
    responses: {
      200: { description: 'The group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Group' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such group or user', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'The user is being deleted, or a limit is reached',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { groupMemberParams } from '#shared/schemas/groups'
import { addGroupMember } from '../../../../services/groups'
import { requireAdmin } from '../../../../utils/authz'
import { validateParams } from '../../../../utils/zod'

export default defineEventHandler((event) => {
  const principal = requireAdmin(event)
  const { group, userId } = validateParams(event, groupMemberParams)
  return addGroupMember(principal, group, userId)
})
