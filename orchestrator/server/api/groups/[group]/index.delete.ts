defineRouteMeta({
  openAPI: {
    tags: ['groups'],
    operationId: 'deleteGroup',
    summary: 'Delete a group',
    description:
      'Admin only. Deletes an empty group: while the group space still holds tasks, scripts, scans (until deleted), uploads or credentials the answer is 409 groupInUse with their counts in details; move or delete them first. Otherwise the group disappears at once for its members and a groupDelete job (202, follow it with getJob) stops the members’ editors, removes the group workspace and the group. Repeating the request for a group that is being deleted answers with its job, or, when its deletion was interrupted before a job existed, checks the group again and starts the job (or answers 409 groupInUse and makes the group visible again).',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    parameters: [{ name: 'group', in: 'path', required: true, schema: { type: 'string', maxLength: 64 }, description: 'group id or name' }],
    responses: {
      202: {
        description: 'Deletion accepted',
        content: {
          'application/json': { schema: { type: 'object', required: ['job'], properties: { job: { $ref: '#/components/schemas/JobRef' } } } },
        },
      },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: { description: 'The group still holds resources (groupInUse)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, setResponseStatus } from 'h3'
import { groupParams } from '#shared/schemas/groups'
import { requestGroupDeletion } from '../../../services/groups'
import { requireAdmin } from '../../../utils/authz'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireAdmin(event)
  const job = await requestGroupDeletion(principal, validateParams(event, groupParams).group)
  setResponseStatus(event, 202)
  return { job }
})
