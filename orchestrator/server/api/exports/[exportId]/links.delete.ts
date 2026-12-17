defineRouteMeta({
  openAPI: {
    tags: ['exports'],
    operationId: 'revokeExportLinks',
    summary: 'Revoke the download links of a parquet export',
    description: 'Every export link of this parquet export stops working at once; get new ones with getExportLinks.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [{ name: 'exportId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    responses: {
      204: { description: 'Revoked' },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such export', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'invalidState: not a parquet export, or a failed one (details.format, details.state)',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  },
})

import { defineEventHandler, sendNoContent } from 'h3'
import { exportIdParams } from '#shared/schemas/analyses'
import { revokeExportLinks } from '../../../services/exports/links'
import { EXPORT_REPRESENTATION_PROJECTION } from '../../../services/exports/service'
import { loadOwned, requireUser } from '../../../utils/authz'
import { useCollections } from '../../../utils/mongo'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { exportId } = validateParams(event, exportIdParams)
  const doc = await loadOwned(useCollections().exports, exportId.toLowerCase(), principal, {
    what: 'export',
    projection: EXPORT_REPRESENTATION_PROJECTION,
  })
  await revokeExportLinks(doc, principal.user.id, { requestId: event.context.requestId as string | undefined })
  return sendNoContent(event)
})
