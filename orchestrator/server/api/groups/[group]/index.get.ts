defineRouteMeta({
  openAPI: {
    tags: ['groups'],
    operationId: 'getGroup',
    summary: 'Get a group',
    description:
      'Returns one group you are a member of (admins: any group), addressed by id or name: members (names; admins also see emails), the privileged-task permission and the worker cap of the group space. Admins also get usage, the number of tasks, scripts, scans, uploads and credentials in the group space, and reach every group, also one that is being deleted (deleting true). For everyone else, a group they are not a member of and a group that is being deleted are 404.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [{ name: 'group', in: 'path', required: true, schema: { type: 'string', maxLength: 64 }, description: 'group id or name' }],
    responses: {
      200: { description: 'The group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Group' } } } },
      404: { description: 'No such group, or not a member', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { groupParams } from '#shared/schemas/groups'
import { getApiGroup } from '../../../services/groups'
import { requireUser } from '../../../utils/authz'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler((event) => {
  const principal = requireUser(event)
  return getApiGroup(principal, validateParams(event, groupParams).group)
})
