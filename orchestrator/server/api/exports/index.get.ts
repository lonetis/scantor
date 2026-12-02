defineRouteMeta({
  openAPI: {
    tags: ['exports'],
    operationId: 'listExports',
    summary: 'List exports',
    description:
      'Lists the background exports of the scans of your spaces (your personal space and your groups; admins: every export), newest first, optionally of one scan (scanId). An export lives in its scan’s space and follows it when the scan moves. Narrow to one space with group (a group id or name), userId (a personal space; others than your own need an admin) or mine=true; at most one of them. Each export shows its format, filter, fields, state (queued, running, ready, failed), row and byte counts and expiry; ready exports carry a presigned download link valid 10 minutes. Page with cursor and limit.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [
      { name: 'scanId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' } },
      {
        name: 'group',
        in: 'query',
        required: false,
        description: 'Only the exports of this group space (group id or name)',
        schema: { type: 'string', maxLength: 64 },
      },
      {
        name: 'userId',
        in: 'query',
        required: false,
        description: 'Only the exports of this user’s personal space (others than your own: admins only)',
        schema: { type: 'string', format: 'uuid' },
      },
      {
        name: 'mine',
        in: 'query',
        required: false,
        description: 'Only the exports of your personal space and your groups (for admins)',
        schema: { type: 'boolean' },
      },
      { name: 'cursor', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
    ],
    responses: {
      200: {
        description: 'A page of exports',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['items', 'nextCursor'],
              properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Export' } }, nextCursor: { type: ['string', 'null'] } },
            },
          },
        },
      },
      400: {
        description: 'Invalid query or more than one of group, userId and mine',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'userId of another user without admin power', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'A group you are not a member of', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    $global: {
      components: {
        schemas: {
          Export: {
            type: 'object',
            description: 'A background export of the analyses of one scan (docs/data-model.md §4.14).',
            required: [
              'id',
              'userId',
              'groupId',
              'group',
              'ownerId',
              'scanId',
              'format',
              'filter',
              'fields',
              'afterSeq',
              'state',
              'bytes',
              'rows',
              'error',
              'jobId',
              'createdAt',
              'finishedAt',
              'updatedAt',
              'expiresAt',
            ],
            properties: {
              id: { type: 'string', format: 'uuid' },
              userId: { type: 'string', description: 'The creator: the user who requested the export.' },
              groupId: { type: ['string', 'null'], format: 'uuid', description: 'The group space of the export’s scan; null for a personal space.' },
              group: { anyOf: [{ $ref: '#/components/schemas/GroupRef' }, { type: 'null' }] },
              ownerId: { type: ['string', 'null'], format: 'uuid', description: 'The user whose personal space holds the export; null for a group space.' },
              scanId: { type: 'string', format: 'uuid' },
              format: { type: 'string', enum: ['jsonl', 'csv'] },
              filter: { type: 'object', additionalProperties: true },
              fields: { type: ['array', 'null'], items: { type: 'string' } },
              afterSeq: { type: ['integer', 'null'] },
              state: { type: 'string', enum: ['queued', 'running', 'ready', 'failed'] },
              bytes: { type: 'integer', minimum: 0 },
              rows: { type: 'integer', minimum: 0 },
              error: {
                type: ['object', 'null'],
                required: ['code', 'message'],
                properties: { code: { type: 'string' }, message: { type: 'string' } },
              },
              jobId: { type: 'string' },
              download: {
                type: 'object',
                description: 'Present when ready: a presigned GET (attachment) valid 10 minutes.',
                required: ['url', 'expiresAt'],
                properties: { url: { type: 'string' }, expiresAt: { type: 'string', format: 'date-time' } },
              },
              createdAt: { type: 'string', format: 'date-time' },
              finishedAt: { type: ['string', 'null'], format: 'date-time' },
              updatedAt: { type: 'string', format: 'date-time' },
              expiresAt: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { listExportsQuery } from '#shared/schemas/analyses'
import { listExports } from '../../services/exports/service'
import { accessFilter, requireUser } from '../../utils/authz'
import { validateQuery } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const query = validateQuery(event, listExportsQuery)
  const access = await accessFilter(principal, { group: query.group, userId: query.userId, mine: query.mine })
  return listExports(access, query.scanId, { limit: query.limit, cursor: query.cursor })
})
