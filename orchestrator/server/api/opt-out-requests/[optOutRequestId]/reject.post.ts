defineRouteMeta({
  openAPI: {
    tags: ['opt-outs'],
    operationId: 'rejectOptOutRequest',
    summary: 'Reject an opt-out request',
    description:
      'Admin only. Rejects a pending opt-out request with an optional note; nothing is opted out. 409 invalidState when the request is no longer pending. Decided requests are deleted after SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS (expiresAt).',
    'x-scantor-scope': 'admin',
    'x-mcp': true,
    'x-admin-only': true,
    parameters: [{ name: 'optOutRequestId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    requestBody: {
      required: false,
      content: {
        'application/json': {
          schema: { type: 'object', additionalProperties: false, properties: { note: { type: 'string', minLength: 1, maxLength: 1000 } } },
        },
      },
    },
    responses: {
      200: { description: 'The rejected request', content: { 'application/json': { schema: { $ref: '#/components/schemas/OptOutRequest' } } } },
      400: { description: 'Invalid input', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      401: { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such opt-out request', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: { description: 'The request is not pending (invalidState)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { optOutRequestIdParams, rejectOptOutRequestBody } from '#shared/schemas/opt-outs'
import { loadOptOutRequest, rejectOptOutRequest } from '../../../services/opt-outs'
import { requireAdmin } from '../../../utils/authz'
import { validateBody, validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireAdmin(event)
  const { optOutRequestId } = validateParams(event, optOutRequestIdParams)
  const request = await loadOptOutRequest(optOutRequestId)
  return rejectOptOutRequest(principal, request, await validateBody(event, rejectOptOutRequestBody))
})
