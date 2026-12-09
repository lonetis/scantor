defineRouteMeta({
  openAPI: {
    tags: ['opt-outs'],
    operationId: 'deleteOptOutRequests',
    summary: 'Delete the pending opt-out requests of a client block',
    description:
      'Admin only. Deletes every pending opt-out request submitted from one client block (an IPv4 /24 or IPv6 /48, as in OptOutRequest.clientBlock), for example a flood of the opt-out form. state must be pending; decided requests stay. Returns the number deleted.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    parameters: [
      { name: 'state', in: 'query', required: true, schema: { type: 'string', enum: ['pending'] } },
      { name: 'clientBlock', in: 'query', required: true, schema: { type: 'string', maxLength: 64 }, description: 'a canonical IPv4 /24 or IPv6 /48' },
    ],
    responses: {
      200: {
        description: 'The number of deleted requests',
        content: { 'application/json': { schema: { type: 'object', required: ['deleted'], properties: { deleted: { type: 'integer', minimum: 0 } } } } },
      },
      400: { description: 'Invalid query', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      401: { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { deleteOptOutRequestsQuery } from '#shared/schemas/opt-outs'
import { deleteOptOutRequests } from '../../services/opt-outs'
import { requireAdmin } from '../../utils/authz'
import { validateQuery } from '../../utils/zod'

export default defineEventHandler((event) => {
  requireAdmin(event)
  return deleteOptOutRequests(validateQuery(event, deleteOptOutRequestsQuery))
})
