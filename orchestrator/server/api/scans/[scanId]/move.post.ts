defineRouteMeta({
  openAPI: {
    tags: ['scans'],
    operationId: 'moveScan',
    summary: 'Move a scan to another space',
    description:
      'Moves a scan into another space: group (a group id or name) is one of your groups (admins: any group), null is your own personal space. Members of the old space lose access to the scan, members of the new one gain it. Only the scan metadata moves: its workers, exports, jobs and events follow, while analyses, files and the task stay where they are (the creator userId never changes). Allowed in every state except deleting and deleted; moving into the current space returns the unchanged scan. Errors: 404 for an unknown scan or a group you cannot use, 409 invalidState while the scan is deleting or deleted or while a script run that is not finished reads it (details.scriptRuns counts them), 403 privilegedNotAllowed when an active privileged scan moves into a space that may not run privileged revisions.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    'x-destructive': true,
    parameters: [{ name: 'scanId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['group'],
            additionalProperties: false,
            properties: { group: { type: ['string', 'null'], maxLength: 64, description: 'A group id or name, or null for your own personal space' } },
          },
        },
      },
    },
    responses: {
      200: { description: 'The moved scan', content: { 'application/json': { schema: { $ref: '#/components/schemas/Scan' } } } },
      400: { description: 'Invalid body', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: {
        description: 'An active privileged scan into a space without canRunPrivileged',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      404: { description: 'No such scan, or a group you cannot use', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'Deleting or deleted, or read by a script run that is not finished',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { moveBody } from '#shared/schemas/groups'
import { scanIdParams } from '#shared/schemas/scans'
import { moveScan } from '../../../services/scans/move'
import { scanRepresentation } from '../../../services/scans/queries'
import { loadOwnedScan, requireUser } from '../../../utils/authz'
import { validateBody, validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { scanId } = validateParams(event, scanIdParams)
  const scan = await loadOwnedScan(principal, scanId)
  const body = await validateBody(event, moveBody)
  return scanRepresentation(await moveScan(principal, scan, body.group), principal)
})
