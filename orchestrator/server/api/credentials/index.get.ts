defineRouteMeta({
  openAPI: {
    tags: ['credentials'],
    operationId: 'listCredentials',
    summary: 'List git credentials',
    description:
      'Lists the git credentials of one space (HTTPS tokens used by importGitTask and pullGitTask), sorted by name: your personal space by default (admins too), with group the credentials of a group you are a member of (admins: any group; else 404), or with userId the credentials of that user’s personal space (others than yourself: admins only, for picking the credential of that user’s task). These are exactly the credentials a task in that space may use. Tokens are write-only: only their last 4 characters are shown. A credential is sent only to its exact host.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [
      {
        name: 'group',
        in: 'query',
        required: false,
        description: 'The credentials of this group space (group id or name)',
        schema: { type: 'string', maxLength: 64 },
      },
      {
        name: 'userId',
        in: 'query',
        required: false,
        description: 'The credentials of this user’s personal space (others than yourself: admins only); not together with group',
        schema: { type: 'string', format: 'uuid' },
      },
    ],
    responses: {
      200: {
        description: 'The credentials of the space',
        content: {
          'application/json': {
            schema: { type: 'object', required: ['items'], properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Credential' } } } },
          },
        },
      },
      400: { description: 'Invalid query (also both group and userId)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'userId of another user without admin power', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'A group you are not a member of', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    $global: {
      components: {
        schemas: {
          Credential: {
            type: 'object',
            description:
              'A git credential: an HTTPS token sent as Basic auth (username:token) to exactly one host. The token itself is never returned. It lives in a space: a group (groupId, group), whose members all use it, or a personal space (ownerId).',
            required: ['id', 'userId', 'groupId', 'group', 'ownerId', 'kind', 'name', 'host', 'username', 'last4', 'lastUsedAt', 'createdAt', 'updatedAt'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              userId: { type: 'string', format: 'uuid', description: 'the creator' },
              groupId: { type: ['string', 'null'], format: 'uuid', description: 'the group space, else null' },
              group: { anyOf: [{ $ref: '#/components/schemas/GroupRef' }, { type: 'null' }] },
              ownerId: { type: ['string', 'null'], format: 'uuid', description: 'the user whose personal space holds it, else null' },
              kind: { type: 'string', enum: ['gitToken'] },
              name: { type: 'string', maxLength: 64 },
              host: { type: 'string', description: 'lowercase host[:port] the token is sent to (exact match)' },
              username: { type: 'string', maxLength: 128 },
              last4: { type: 'string', description: 'the last 4 characters of the token' },
              lastUsedAt: { type: ['string', 'null'], format: 'date-time' },
              createdAt: { type: 'string', format: 'date-time' },
              updatedAt: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { listCredentialsQuery } from '#shared/schemas/tasks'
import { listCredentials } from '../../services/credentials'
import { requireUser } from '../../utils/authz'
import { validateQuery } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  return listCredentials(principal, validateQuery(event, listCredentialsQuery))
})
