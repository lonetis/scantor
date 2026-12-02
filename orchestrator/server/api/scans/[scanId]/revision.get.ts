defineRouteMeta({
  openAPI: {
    tags: ['scans'],
    operationId: 'getScanRevision',
    summary: 'Get the revision of a scan',
    description:
      'Returns the revision a scan runs (pinned at start): the same representation as getRevision, read through the scan, so everyone who can see the scan can read it even when its task lives in another space or was moved. When the task lives in a space you cannot access (admins access every space), groupId, group and ownerId are null and ref is the bare <task>@<number>, so the revision never discloses that space. 404 for an unknown scan or when the revision was deleted.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [{ name: 'scanId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    responses: {
      200: { description: 'The revision of the scan', content: { 'application/json': { schema: { $ref: '#/components/schemas/Revision' } } } },
      404: { description: 'No such scan, or its revision was deleted', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { scanIdParams } from '#shared/schemas/scans'
import { scanRevisionRepresentation } from '../../../services/scans/queries'
import { loadOwnedScan, requireUser } from '../../../utils/authz'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { scanId } = validateParams(event, scanIdParams)
  return scanRevisionRepresentation(await loadOwnedScan(principal, scanId), principal)
})
