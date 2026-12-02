defineRouteMeta({
  openAPI: {
    tags: ['uploads'],
    operationId: 'deleteUpload',
    summary: 'Delete an upload',
    description:
      'Deletes an upload of your personal space or of one of your groups (any member may delete a group’s upload). 409 uploadInUse while a scan (in any state but deleted) references it: details.scans counts those scans, and details.scanId names one of them only when you can access it.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [{ name: 'uploadId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    responses: {
      204: { description: 'Deleted' },
      404: { description: 'No such upload', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: { description: 'A scan references the upload', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, sendNoContent } from 'h3'
import { uploadParams } from '#shared/schemas/tasks'
import { deleteUpload } from '../../../services/uploads'
import { requireUser } from '../../../utils/authz'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { uploadId } = validateParams(event, uploadParams)
  await deleteUpload(principal, uploadId)
  return sendNoContent(event)
})
