defineRouteMeta({
  openAPI: {
    tags: ['jobs'],
    operationId: 'listJobs',
    summary: 'List background jobs',
    description:
      'Lists the background jobs of your spaces (revision builds, test runs, scan deletions, retry-failed runs, exports, task deletions, bundles), newest first, with kind, subject, state (queued, running, succeeded, failed, cancelled), progress, attempts and the error of a failed job. A job lives in its subject’s space: the jobs of a group’s tasks, scripts and scans are visible to every member of the group, whoever started them. Filter by kind and state, and by at most one space: group (a group you are a member of, else 404), userId (a personal space; others than your own need an admin, else 403) or mine=true (your personal space and your groups). Admins see every job (including user and group deletions, opt-out refreshes and previews and other system jobs). Page with cursor and limit.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [
      {
        name: 'kind',
        in: 'query',
        required: false,
        schema: {
          type: 'string',
          enum: [
            'revisionBuild',
            'testRun',
            'scanDelete',
            'scanRetryFailed',
            'export',
            'taskDelete',
            'userPurge',
            'notification',
            'scriptRun',
            'scriptDelete',
            'bundle',
            'groupDelete',
            'optOutRefresh',
            'optOutPreview',
          ],
        },
      },
      { name: 'state', in: 'query', required: false, schema: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] } },
      {
        name: 'group',
        in: 'query',
        required: false,
        description: 'Only the jobs of this group space (group id or name)',
        schema: { type: 'string', maxLength: 64 },
      },
      {
        name: 'userId',
        in: 'query',
        required: false,
        description: 'Only the jobs of this user’s personal space (others than your own: admins only)',
        schema: { type: 'string', format: 'uuid' },
      },
      {
        name: 'mine',
        in: 'query',
        required: false,
        description: 'Only the jobs of your personal space and your groups (for admins)',
        schema: { type: 'boolean' },
      },
      { name: 'cursor', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
    ],
    responses: {
      200: {
        description: 'A page of jobs',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['items', 'nextCursor'],
              properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Job' } }, nextCursor: { type: ['string', 'null'] } },
            },
          },
        },
      },
      400: { description: 'Invalid query', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'userId of another user without admin power', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'A group you are not a member of', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    $global: {
      components: {
        schemas: {
          Job: {
            type: 'object',
            description: 'A resumable background job (docs/data-model.md §4.12).',
            required: [
              'id',
              'kind',
              'userId',
              'groupId',
              'group',
              'ownerId',
              'subject',
              'state',
              'progress',
              'attempts',
              'error',
              'createdAt',
              'startedAt',
              'finishedAt',
            ],
            properties: {
              id: { type: 'string', format: 'uuid' },
              userId: { type: ['string', 'null'], format: 'uuid', description: 'the user whose action created the job (null for system jobs)' },
              groupId: { type: ['string', 'null'], format: 'uuid', description: 'the group space of the job’s subject, else null' },
              group: { anyOf: [{ $ref: '#/components/schemas/GroupRef' }, { type: 'null' }] },
              ownerId: { type: ['string', 'null'], format: 'uuid', description: 'the user whose personal space holds the subject, else null' },
              kind: {
                type: 'string',
                enum: [
                  'revisionBuild',
                  'testRun',
                  'scanDelete',
                  'scanRetryFailed',
                  'export',
                  'taskDelete',
                  'userPurge',
                  'notification',
                  'scriptRun',
                  'scriptDelete',
                  'bundle',
                  'groupDelete',
                  'optOutRefresh',
                  'optOutPreview',
                ],
              },
              subject: {
                type: 'object',
                required: ['kind', 'id'],
                properties: {
                  kind: {
                    type: 'string',
                    enum: ['revision', 'testRun', 'scan', 'export', 'task', 'user', 'notification', 'scriptRun', 'script', 'bundle', 'group', 'optOut'],
                  },
                  id: { type: 'string' },
                },
              },
              state: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] },
              progress: {
                type: 'object',
                required: ['done', 'total'],
                properties: { done: { type: 'integer', minimum: 0 }, total: { type: ['integer', 'null'], minimum: 0 } },
              },
              attempts: { type: 'integer', minimum: 0 },
              error: {
                type: ['object', 'null'],
                required: ['code', 'message'],
                properties: { code: { type: 'string' }, message: { type: 'string' } },
              },
              createdAt: { type: 'string', format: 'date-time' },
              startedAt: { type: ['string', 'null'], format: 'date-time' },
              finishedAt: { type: ['string', 'null'], format: 'date-time' },
            },
          },
        },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import type { Filter } from 'mongodb'
import { listJobsQuery } from '#shared/schemas/jobs'
import { toApiJobs } from '../../services/jobs/mappers'
import type { JobDoc } from '../../types/documents'
import { accessFilter, requireUser } from '../../utils/authz'
import { useCollections } from '../../utils/mongo'
import { findPage } from '../../utils/pagination'
import { validateQuery } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const query = validateQuery(event, listJobsQuery)
  // Server-built clauses only, combined with $and (index {spaceId: 1, createdAt: -1, _id: -1}). System jobs have no
  // space (spaceId null) and only admins see them.
  const clauses: Filter<JobDoc>[] = [await accessFilter(principal, { group: query.group, userId: query.userId, mine: query.mine })]
  if (query.kind) clauses.push({ kind: query.kind })
  if (query.state) clauses.push({ state: query.state })
  const page = await findPage(useCollections().jobs, { $and: clauses }, { limit: query.limit, cursor: query.cursor }, (doc) => doc)
  return { items: await toApiJobs(page.items), nextCursor: page.nextCursor }
})
