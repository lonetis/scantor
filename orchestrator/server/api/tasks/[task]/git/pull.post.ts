defineRouteMeta({
  openAPI: {
    tags: ['git'],
    operationId: 'pullGitTask',
    summary: 'Pull a git task',
    description:
      'Updates the workspace of a task imported from git to the current remote state of its ref (fast-forward only). 409 gitDiverged when the workspace changed since the last import or pull, or when the remote history is not a fast-forward; force=true overwrites the workspace anyway. Pull never publishes; call publishRevision afterwards. Returns the previous and the new commit and whether the content changed. The pull uses the git credential of the task only while it is in the task’s space; credentialId replaces it (a credential of the task’s space, or null for none) and is stored once the pull succeeded. 404 when credentialId is not a credential of the task’s space; 409 invalidState for tasks not imported from git, while the task is being moved, or when the stored credential is in another space (details.reason credentialNotInSpace: pass credentialId); 422 gitFailed.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [
      {
        name: 'task',
        in: 'path',
        required: true,
        description: 'Task id, one of your task names, or <group>/<name> for a task of one of your groups (send the / as %2F).',
        schema: { type: 'string', maxLength: 129 },
      },
    ],
    requestBody: {
      required: false,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              force: { type: 'boolean', default: false },
              credentialId: {
                type: ['string', 'null'],
                format: 'uuid',
                description: 'replaces the stored git credential: a credential of the task’s space, or null to pull without one',
              },
            },
          },
        },
      },
    },
    responses: {
      200: {
        description: 'Pulled',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['task', 'previousCommit', 'commit', 'changed'],
              properties: {
                task: { $ref: '#/components/schemas/Task' },
                previousCommit: { type: 'string' },
                commit: { type: 'string' },
                changed: { type: 'boolean' },
              },
            },
          },
        },
      },
      404: {
        description: 'No such task, or no such credential in the task’s space',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      409: {
        description: 'Diverged, not a git task, being moved, or the stored credential is in another space',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      422: { description: 'git failed or invalid manifest', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { pullGitBody, taskParams } from '#shared/schemas/tasks'
import { pullGitTask } from '../../../../services/tasks/git'
import { apiTask } from '../../../../services/tasks/mappers'
import { requireUser, resolveTask } from '../../../../utils/authz'
import { validateBody, validateParams } from '../../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { task } = validateParams(event, taskParams)
  const resolved = await resolveTask(principal, task)
  const body = await validateBody(event, pullGitBody)
  const outcome = await pullGitTask(resolved, principal.user.id, { force: body.force, credentialId: body.credentialId })
  return { task: await apiTask(outcome.task), previousCommit: outcome.previousCommit, commit: outcome.commit, changed: outcome.changed }
})
