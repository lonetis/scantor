defineRouteMeta({
  openAPI: {
    tags: ['opt-outs'],
    operationId: 'refreshOptOuts',
    summary: 'Refresh the opt-out list now',
    description:
      'Admin only. Starts an optOutRefresh job (202): it resolves the domains and expands the AS numbers of the opt-out list (full, the default: all of them, as the daily refresh does; full false: only the pending and failed ones), compiles the blocklist and wakes the nodes when it changed. An active refresh job is answered as it is. Follow it with getJob.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    requestBody: {
      required: false,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { full: { type: 'boolean', default: true, description: 'resolve every domain and AS number (false: only pending and failed ones)' } },
          },
        },
      },
    },
    responses: {
      202: {
        description: 'The refresh job',
        content: {
          'application/json': { schema: { type: 'object', required: ['job'], properties: { job: { $ref: '#/components/schemas/JobRef' } } } },
        },
      },
      400: { description: 'Invalid input', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      401: { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, setResponseStatus } from 'h3'
import { refreshOptOutsBody } from '#shared/schemas/opt-outs'
import { refreshOptOuts } from '../../services/opt-outs'
import { requireAdmin } from '../../utils/authz'
import { validateBody } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  requireAdmin(event)
  const result = await refreshOptOuts(await validateBody(event, refreshOptOutsBody))
  setResponseStatus(event, 202)
  return result
})
