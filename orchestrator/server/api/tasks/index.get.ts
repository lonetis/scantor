defineRouteMeta({
  openAPI: {
    tags: ['tasks'],
    operationId: 'listTasks',
    summary: 'List tasks',
    description:
      'Lists your personal tasks and the tasks of your groups, newest first. Each task carries its space (group is null for a personal task; address a group task as <group>/<name>), its cached workspace status (workspace.dirty = the workspace differs from the latest published revision), its latest revision and its latest ready revision (the target of "<name>@latest"). Filter with q (substring of name or description) and language; narrow to one space with group (a group id or name), userId (a personal space; only your own unless admin) or mine=true (your personal space and groups; meant for admins). Admins see every task. Page with cursor and limit.',
    'x-scantor-scope': 'owner',
    'x-mcp': true,
    parameters: [
      { name: 'q', in: 'query', required: false, description: 'Case-insensitive substring of the name or description.', schema: { type: 'string', maxLength: 64 } },
      { name: 'language', in: 'query', required: false, schema: { type: 'string', enum: ['python', 'typescript', 'javascript', 'go'] } },
      { name: 'cursor', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
      {
        name: 'group',
        in: 'query',
        required: false,
        description: 'Only the tasks of this group (id or name; you must be a member unless admin).',
        schema: { type: 'string', maxLength: 64 },
      },
      {
        name: 'userId',
        in: 'query',
        required: false,
        description: 'Only the tasks of this user’s personal space (others than yourself: admins only).',
        schema: { type: 'string', format: 'uuid' },
      },
      {
        name: 'mine',
        in: 'query',
        required: false,
        description: 'Only your personal space and your groups (for admins, who see everything otherwise).',
        schema: { type: 'boolean' },
      },
    ],
    responses: {
      200: {
        description: 'A page of tasks',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['items', 'nextCursor'],
              properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Task' } }, nextCursor: { type: ['string', 'null'] } },
            },
          },
        },
      },
      400: {
        description: 'Invalid query (also more than one of group, userId and mine)',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      403: { description: 'userId of another user without admin power', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such group (or not a member)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    $global: {
      components: {
        schemas: {
          RevisionPointer: {
            type: 'object',
            required: ['id', 'number', 'state', 'packSha256', 'createdAt'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              number: { type: 'integer', minimum: 1 },
              state: { type: 'string', enum: ['queued', 'building', 'ready', 'failed'] },
              packSha256: { type: 'string' },
              createdAt: { type: 'string', format: 'date-time' },
            },
          },
          Task: {
            type: 'object',
            description:
              'A task: a folder in the workspace of its space (manifest scantor.yaml, Dockerfile, entry file) identified by a name unique in that space; your personal space or a group space (address it as <group>/<name>). Revisions are immutable published builds of it.',
            required: [
              'id',
              'userId',
              'groupId',
              'group',
              'ownerId',
              'name',
              'language',
              'source',
              'workspace',
              'revisionCount',
              'latestRevision',
              'latestReadyRevision',
              'privileged',
              'createdAt',
              'updatedAt',
            ],
            properties: {
              id: { type: 'string', format: 'uuid' },
              userId: { type: 'string', description: 'the creator' },
              groupId: { type: ['string', 'null'], format: 'uuid', description: 'the group of a group task; null for a personal task' },
              group: { anyOf: [{ $ref: '#/components/schemas/GroupRef' }, { type: 'null' }], description: 'the group of a group task' },
              ownerId: { type: ['string', 'null'], description: 'the user whose personal space holds the task; null for a group task' },
              name: { type: 'string', description: 'slug, unique in its space, immutable; equals the manifest name' },
              language: { type: 'string', enum: ['python', 'typescript', 'javascript', 'go'] },
              description: { type: ['string', 'null'] },
              source: {
                type: 'object',
                required: ['kind'],
                properties: {
                  kind: { type: 'string', enum: ['scaffold', 'upload', 'git'] },
                  template: { type: 'string' },
                  git: {
                    type: 'object',
                    properties: {
                      url: { type: 'string' },
                      ref: { type: 'string' },
                      path: { type: 'string' },
                      credentialId: { type: ['string', 'null'], description: 'a git credential of the task’s space; a pull uses it only while it is there' },
                      commit: { type: 'string' },
                      packSha256: { type: 'string', description: 'workspace pack hash right after the last import or pull' },
                      pulledAt: { type: 'string', format: 'date-time' },
                    },
                  },
                },
              },
              workspace: {
                type: 'object',
                description: 'Cached workspace status, refreshed whenever a helper computes it (getTaskWorkspace computes it fresh).',
                required: ['packSha256', 'fileCount', 'bytes', 'dirty', 'lastSyncSha256', 'checkedAt'],
                properties: {
                  packSha256: { type: ['string', 'null'] },
                  fileCount: { type: 'integer' },
                  bytes: { type: 'integer' },
                  dirty: { type: 'boolean', description: 'true when the workspace differs from the latest revision (or no revision exists)' },
                  lastSyncSha256: { type: ['string', 'null'], description: 'pack hash after the last upload, git import or pull' },
                  checkedAt: { type: ['string', 'null'], format: 'date-time' },
                },
              },
              revisionCount: { type: 'integer', minimum: 0 },
              latestRevision: { anyOf: [{ $ref: '#/components/schemas/RevisionPointer' }, { type: 'null' }] },
              latestReadyRevision: { anyOf: [{ $ref: '#/components/schemas/RevisionPointer' }, { type: 'null' }] },
              privileged: { type: 'boolean' },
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
import { listTasksQuery } from '#shared/schemas/tasks'
import { listTasks } from '../../services/tasks'
import { requireUser } from '../../utils/authz'
import { validateQuery } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const query = validateQuery(event, listTasksQuery)
  return listTasks(principal, query)
})
