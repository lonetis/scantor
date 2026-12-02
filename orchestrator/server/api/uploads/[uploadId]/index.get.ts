defineRouteMeta({
  openAPI: {
    tags: ['uploads'],
    operationId: 'getUpload',
    summary: 'Get an upload',
    description:
      'Returns an upload of your personal space or of one of your groups: name, size, content hash, number of non-empty lines, its space (groupId, group, ownerId) and its creator (userId). 404 for an upload of another space.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [{ name: 'uploadId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    responses: {
      200: { description: 'The upload', content: { 'application/json': { schema: { $ref: '#/components/schemas/Upload' } } } },
      404: { description: 'No such upload', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { uploadParams } from '#shared/schemas/tasks'
import { getUpload } from '../../../services/uploads'
import { requireUser } from '../../../utils/authz'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { uploadId } = validateParams(event, uploadParams)
  return getUpload(principal, uploadId)
})
