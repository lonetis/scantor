defineRouteMeta({
  openAPI: {
    tags: ['opt-outs'],
    operationId: 'deleteOptOut',
    summary: 'Delete an opt-out',
    description:
      'Admin only. Removes a target from the opt-out list: once the refresh job compiled the blocklist again (seconds later), the nodes stop blocking it. A removal never holds workers back.',
    'x-scantor-scope': 'admin',
    'x-mcp': true,
    'x-admin-only': true,
    parameters: [{ name: 'optOutId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    responses: {
      204: { description: 'Deleted' },
      401: { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such opt-out', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, sendNoContent } from 'h3'
import { optOutIdParams } from '#shared/schemas/opt-outs'
import { deleteOptOut, loadOptOut } from '../../../services/opt-outs'
import { requireAdmin } from '../../../utils/authz'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  requireAdmin(event)
  const { optOutId } = validateParams(event, optOutIdParams)
  await deleteOptOut(await loadOptOut(optOutId))
  return sendNoContent(event)
})
