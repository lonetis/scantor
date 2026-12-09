defineRouteMeta({
  openAPI: {
    tags: ['opt-outs'],
    operationId: 'deleteOptOutRequest',
    summary: 'Delete an opt-out request',
    description:
      'Admin only. Deletes an opt-out request in any state with the submitter’s contact data and address. The opt-outs an approval created stay on the list (their optOutRequestId then names a deleted request).',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    parameters: [{ name: 'optOutRequestId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    responses: {
      204: { description: 'Deleted' },
      401: { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such opt-out request', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, sendNoContent } from 'h3'
import { optOutRequestIdParams } from '#shared/schemas/opt-outs'
import { deleteOptOutRequest, loadOptOutRequest } from '../../../services/opt-outs'
import { requireAdmin } from '../../../utils/authz'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  requireAdmin(event)
  const { optOutRequestId } = validateParams(event, optOutRequestIdParams)
  await deleteOptOutRequest(await loadOptOutRequest(optOutRequestId))
  return sendNoContent(event)
})
