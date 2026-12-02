defineRouteMeta({
  openAPI: {
    tags: ['uploads'],
    operationId: 'listUploads',
    summary: 'List uploads',
    description:
      'Lists the uploaded list files of one space, newest first: your personal space by default (admins too), with group the uploads of a group you are a member of (admins: any group; else 404), or with userId the uploads of that user’s personal space (others than yourself: admins only, for picking the uploads of that user’s task). These are exactly the uploads a scan or test run in that space may reference. Page with cursor and limit.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [
      {
        name: 'group',
        in: 'query',
        required: false,
        description: 'The uploads of this group space (group id or name)',
        schema: { type: 'string', maxLength: 64 },
      },
      {
        name: 'userId',
        in: 'query',
        required: false,
        description: 'The uploads of this user’s personal space (others than yourself: admins only); not together with group',
        schema: { type: 'string', format: 'uuid' },
      },
      { name: 'cursor', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
    ],
    responses: {
      200: {
        description: 'A page of uploads',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['items', 'nextCursor'],
              properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Upload' } }, nextCursor: { type: ['string', 'null'] } },
            },
          },
        },
      },
      400: { description: 'Invalid query (also both group and userId)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'userId of another user without admin power', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'A group you are not a member of', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { listUploadsQuery } from '#shared/schemas/tasks'
import { listUploads } from '../../services/uploads'
import { requireUser } from '../../utils/authz'
import { validateQuery } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  return listUploads(principal, validateQuery(event, listUploadsQuery))
})
