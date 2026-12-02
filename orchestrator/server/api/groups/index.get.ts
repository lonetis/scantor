defineRouteMeta({
  openAPI: {
    tags: ['groups'],
    operationId: 'listGroups',
    summary: 'List groups',
    description:
      'Lists the groups you are a member of (admins: every group), newest first. A group shares a space: its members see and use its tasks, scripts, scans, uploads and credentials. Address a group task or script by its qualified name <group>/<name> (for example team-a/echo, or team-a/echo@3 for a revision); a bare name always means your personal space. Groups are managed by admins. Filter with q (a name prefix); admins may filter by member with userId. Page with cursor and limit.',
    'x-scantor-scope': 'owner',
    'x-mcp': true,
    parameters: [
      { name: 'q', in: 'query', required: false, schema: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' }, description: 'group name prefix' },
      {
        name: 'userId',
        in: 'query',
        required: false,
        schema: { type: 'string', format: 'uuid' },
        description: 'admins: only groups with this member; others: only their own id',
      },
      { name: 'cursor', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
    ],
    responses: {
      200: {
        description: 'A page of groups',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['items', 'nextCursor'],
              properties: { items: { type: 'array', items: { $ref: '#/components/schemas/GroupSummary' } }, nextCursor: { type: ['string', 'null'] } },
            },
          },
        },
      },
      400: { description: 'Invalid query', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Another user filter without admin power', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    $global: {
      components: {
        schemas: {
          GroupSummary: {
            type: 'object',
            required: ['id', 'name', 'description', 'memberCount', 'deleting', 'createdAt'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              name: { type: 'string', description: 'immutable; the <group> of qualified names <group>/<name>' },
              description: { type: ['string', 'null'] },
              memberCount: { type: 'integer' },
              deleting: { type: 'boolean', description: 'only admins see groups that are being deleted' },
              createdAt: { type: 'string', format: 'date-time' },
            },
          },
          GroupMember: {
            type: 'object',
            required: ['id', 'name'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              name: { type: 'string' },
              email: { type: 'string', description: 'admins only' },
            },
          },
          Group: {
            type: 'object',
            required: ['id', 'name', 'description', 'memberCount', 'deleting', 'createdAt', 'members', 'canRunPrivileged', 'maxWorkers'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              name: { type: 'string' },
              description: { type: ['string', 'null'] },
              memberCount: { type: 'integer' },
              deleting: { type: 'boolean' },
              createdAt: { type: 'string', format: 'date-time' },
              members: { type: 'array', items: { $ref: '#/components/schemas/GroupMember' } },
              canRunPrivileged: { type: 'boolean', description: 'the group space may run privileged revisions' },
              maxWorkers: { type: 'integer', description: 'cap on the active workers of the group space; 0 = unlimited' },
              usage: {
                type: 'object',
                description: 'admins only: documents in the group space',
                properties: {
                  tasks: { type: 'integer' },
                  scripts: { type: 'integer' },
                  scans: { type: 'integer' },
                  uploads: { type: 'integer' },
                  credentials: { type: 'integer' },
                },
              },
            },
          },
        },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { listGroupsQuery } from '#shared/schemas/groups'
import { listApiGroups } from '../../services/groups'
import { requireUser } from '../../utils/authz'
import { validateQuery } from '../../utils/zod'

export default defineEventHandler((event) => {
  const principal = requireUser(event)
  return listApiGroups(principal, validateQuery(event, listGroupsQuery))
})
