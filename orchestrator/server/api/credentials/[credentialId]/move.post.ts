defineRouteMeta({
  openAPI: {
    tags: ['credentials'],
    operationId: 'moveCredential',
    summary: 'Move a git credential to another space',
    description:
      'Moves a git credential of your personal space or of one of your groups into another space: group names a group you are a member of (admins: any group; else 404), null your own personal space. Members of the old space lose access, and every member of a target group may use it. Only the credential’s space changes (the token is kept), and moving it to the space it is in returns it unchanged. 409 alreadyExists when its name is taken in the target space; 409 invalidState while tasks outside the target space pull with it (details.tasks: a count). Writes a credential.moved event into the new space.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    'x-destructive': true,
    parameters: [{ name: 'credentialId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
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
      200: { description: 'The moved credential', content: { 'application/json': { schema: { $ref: '#/components/schemas/Credential' } } } },
      400: { description: 'Invalid input', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such credential or group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'Name taken in the target space, or still used by tasks outside it',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { credentialParams } from '#shared/schemas/tasks'
import { moveBody } from '#shared/schemas/groups'
import { loadCredential, moveCredential } from '../../../services/credentials'
import { requireUser } from '../../../utils/authz'
import { validateBody, validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { credentialId } = validateParams(event, credentialParams)
  const credential = await loadCredential(principal, credentialId)
  const { group } = await validateBody(event, moveBody)
  return moveCredential(principal, credential, group)
})
