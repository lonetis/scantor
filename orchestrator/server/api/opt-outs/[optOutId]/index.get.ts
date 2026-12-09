defineRouteMeta({
  openAPI: {
    tags: ['opt-outs'],
    operationId: 'getOptOut',
    summary: 'Get an opt-out',
    description:
      'Admin only. One opt-out with its resolution; for an AS number resolution.prefixes lists every announced prefix the blocklist holds for it (listOptOuts gives only their number).',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    parameters: [{ name: 'optOutId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    responses: {
      200: { description: 'The opt-out', content: { 'application/json': { schema: { $ref: '#/components/schemas/OptOut' } } } },
      401: { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such opt-out', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { optOutIdParams } from '#shared/schemas/opt-outs'
import { getOptOut, loadOptOut } from '../../../services/opt-outs'
import { requireAdmin } from '../../../utils/authz'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  requireAdmin(event)
  const { optOutId } = validateParams(event, optOutIdParams)
  return getOptOut(await loadOptOut(optOutId))
})
