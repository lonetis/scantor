defineRouteMeta({
  openAPI: {
    tags: ['scripts'],
    operationId: 'createScript',
    summary: 'Create a script from the scaffold',
    description:
      'Creates a Python script in your personal space, or with group in one of your groups, and renders the script scaffold into the workspace of that space (folder .scripts/<name>/): scantor-script.yaml, Dockerfile, requirements.txt, models.py (paste the Result model of the task whose results you evaluate) and a working main.py that streams the succeeded analyses of the first scan, counts them, reports progress, writes a CSV output and returns a summary. Next steps: read the scripts guide (getAuthoringGuide with language python and kind script, or the resource scantor://guide/scripts), edit the files (writeScriptFiles or the editor), then startScriptRun with settings.limit for a sample run before a full run. A group script is addressed as <group>/<name> and reads the scans of the group. 409 alreadyExists when the name is taken in that space or a folder of that name already exists there (tasks and scripts may share a name); 400 for a reserved name (upload, import-git, new, latest); 404 for a group that is not one of yours.',
    'x-scantor-scope': 'owner',
    'x-mcp': true,
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['name'],
            properties: {
              name: { type: 'string', pattern: '^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$', description: 'slug unique in the target space; immutable' },
              description: { type: 'string', maxLength: 1024 },
              group: {
                type: ['string', 'null'],
                maxLength: 64,
                description: 'the group (id or name) to create the script in; omitted or null: your personal space',
              },
            },
          },
        },
      },
    },
    responses: {
      201: { description: 'The script (recentRuns is empty)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Script' } } } },
      400: { description: 'Invalid input', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such group, or not one of yours', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: { description: 'Name or folder taken in the target space', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      413: { description: 'The workspace is full', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      503: { description: 'No workspace helper slot became free', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, setResponseStatus } from 'h3'
import { createScriptBody } from '#shared/schemas/scripts'
import { createScript } from '../../services/scripts'
import { requireUser } from '../../utils/authz'
import { validateBody } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const body = await validateBody(event, createScriptBody)
  const script = await createScript(principal, body)
  setResponseStatus(event, 201)
  return script
})
