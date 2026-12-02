defineRouteMeta({
  openAPI: {
    tags: ['groups'],
    operationId: 'removeGroupMember',
    summary: 'Remove a group member',
    description:
      'Admin only. Removes a user from a group (idempotent): the user loses access to the group space with the next request, and an editor of the user that mounts the group workspace stops at once. Resources the user created in the group stay with the group.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    parameters: [
      { name: 'group', in: 'path', required: true, schema: { type: 'string', maxLength: 64 }, description: 'group id or name' },
      { name: 'userId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
    ],
    responses: {
      204: { description: 'Removed' },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, sendNoContent } from 'h3'
import { groupMemberParams } from '#shared/schemas/groups'
import { removeGroupMember } from '../../../../services/groups'
import { requireAdmin } from '../../../../utils/authz'
import { validateParams } from '../../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireAdmin(event)
  const { group, userId } = validateParams(event, groupMemberParams)
  await removeGroupMember(principal, group, userId)
  return sendNoContent(event)
})
