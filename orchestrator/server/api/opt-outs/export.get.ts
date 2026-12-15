defineRouteMeta({
  openAPI: {
    tags: ['opt-outs'],
    operationId: 'exportOptOuts',
    summary: 'Export the opt-out list',
    description:
      'Admin only. Downloads the whole opt-out list of this master as an attachment (scantor-opt-outs-<YYYYMMDD>.json or .txt), sorted by kind and value. format json (default) is the file importOptOuts takes: {format: scantor-opt-outs, version: 1, exportedAt, count, optOuts: [{kind, value, blockAddresses, note, createdAt, updatedAt}]}, without ids, request links, admins or resolutions (they belong to this master or are resolved again). format text is one canonical value per line, for other tools; it loses notes and DNS-only domains.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    parameters: [{ name: 'format', in: 'query', required: false, schema: { type: 'string', enum: ['json', 'text'], default: 'json' } }],
    responses: {
      200: {
        description: 'The opt-out list',
        content: {
          'application/json': { schema: { $ref: '#/components/schemas/OptOutExportFile' } },
          'text/plain': { schema: { type: 'string', description: 'One canonical value per line, sorted by kind and value' } },
        },
      },
      400: { description: 'Invalid query', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      401: { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, setResponseHeader } from 'h3'
import { exportOptOutsQuery } from '#shared/schemas/opt-outs'
import { renderOptOutExport } from '../../services/opt-outs/transfer'
import { requireAdmin } from '../../utils/authz'
import { contentDisposition } from '../../utils/s3'
import { validateQuery } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  requireAdmin(event)
  const { format } = validateQuery(event, exportOptOutsQuery)
  const { contentType, fileName, body } = await renderOptOutExport(format)
  setResponseHeader(event, 'Content-Type', contentType)
  setResponseHeader(event, 'Content-Disposition', contentDisposition('attachment', fileName))
  return body
})
