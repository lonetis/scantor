defineRouteMeta({
  openAPI: {
    tags: ['uploads'],
    operationId: 'moveUpload',
    summary: 'Move an upload to another space',
    description:
      'Moves an upload of your personal space or of one of your groups into another space: group names a group you are a member of (admins: any group; else 404), null your own personal space. Members of the old space lose access. Only the upload’s space changes (its content, id and creator stay), and moving it to the space it is in returns it unchanged. 409 alreadyExists when the target space already holds an upload with the same content (details.uploadId); 409 uploadInUse while scans (any state but deleted) or unfinished test runs outside the target space reference it (details.scans, details.testRuns: counts). Writes an upload.moved event into the new space.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    'x-destructive': true,
    parameters: [{ name: 'uploadId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['group'],
            properties: { group: { type: ['string', 'null'], maxLength: 64, description: 'target group id or name; null: your personal space' } },
          },
        },
      },
    },
    responses: {
      200: { description: 'The moved upload', content: { 'application/json': { schema: { $ref: '#/components/schemas/Upload' } } } },
      400: { description: 'Invalid input', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such upload or group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'Same content in the target space, or still referenced outside it',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { moveBody } from '#shared/schemas/groups'
import { uploadParams } from '#shared/schemas/tasks'
import { loadUpload, moveUpload } from '../../../services/uploads'
import { requireUser } from '../../../utils/authz'
import { validateBody, validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { uploadId } = validateParams(event, uploadParams)
  const upload = await loadUpload(principal, uploadId)
  const { group } = await validateBody(event, moveBody)
  return moveUpload(principal, upload, group)
})
