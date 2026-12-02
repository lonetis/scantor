defineRouteMeta({
  openAPI: {
    tags: ['editor'],
    operationId: 'createEditorSession',
    summary: 'Open the browser editor',
    description:
      'Starts your browser editor if it is stopped and returns a one-time URL on the editor origin (valid 60 s, single use) that signs the browser in to the editor. The response does not wait for the editor to become ready: `editor.state` is `starting` or `running`. `open` names a task whose folder the editor opens, `openScript` a script (folder .scripts/<name>); they cannot be combined, and without either the editor opens your workspace (with your groups\' workspaces next to it when it mounts any). A bare name is looked up in your personal space; `<group>/<name>`, or the name plus `group` (a group id or name), in one of your groups, by membership only (admins too). Session or `default` API key only: the editor\'s own API key gets 403. 404 for an unknown task, script or group; 409 `invalidState` with `details.restartRequired` when the running editor started before you joined that group (restart it to mount the group); 429 when SCANTOR_EDITOR_MAX_RUNNING editors are already starting or running.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    requestBody: {
      required: false,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              open: {
                type: 'string',
                minLength: 1,
                maxLength: 129,
                pattern: '^([a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?/)?[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$',
                description: 'a task name (your personal space) or <group>/<name> (one of your groups); the editor opens its folder',
              },
              openScript: {
                type: 'string',
                minLength: 1,
                maxLength: 129,
                pattern: '^([a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?/)?[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$',
                description: 'a script name or <group>/<name>; the editor opens its folder .scripts/<name> (not together with open)',
              },
              group: {
                type: 'string',
                minLength: 1,
                maxLength: 64,
                description: 'id or name of one of your groups whose task or script open or openScript names (not with a qualified name)',
              },
            },
            not: { required: ['open', 'openScript'] },
          },
        },
      },
    },
    responses: {
      201: { description: 'The one-time editor URL', content: { 'application/json': { schema: { $ref: '#/components/schemas/EditorSession' } } } },
      400: {
        description: 'Invalid body (also open together with openScript, or group without either)',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'The editor API key cannot open editor sessions', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'Unknown task, script or group', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'The editor is still stopping, or does not mount the group yet (details.restartRequired)',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      429: { description: 'Too many editors are running', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, setResponseStatus } from 'h3'
import { createEditorSessionBody } from '#shared/schemas/editor'
import type { EditorSession } from '#shared/types/editor'
import { useEditorRuntime } from '../../services/editor'
import { assertFolderMounted, resolveEditorFolder } from '../../services/editor/open'
import { requireUser } from '../../utils/authz'
import { useConfig } from '../../utils/config'
import { isoDate, isoDateOrNull } from '../../utils/serialize'
import { validateBody } from '../../utils/zod'

export default defineEventHandler(async (event): Promise<EditorSession> => {
  const principal = requireUser(event, { editorKey: false })
  const body = await validateBody(event, createEditorSessionBody)
  // Membership only, also for admins: the editor shows the caller's workspace and those of the caller's groups.
  const target = await resolveEditorFolder(principal, body)
  const runtime = useEditorRuntime()
  const editor = await runtime.manager.ensureStarted({ id: principal.user.id, email: principal.user.email })
  assertFolderMounted(editor, target)
  const { code, expiresAt } = runtime.codes.issue(principal.user.id, target?.folder ?? null)
  setResponseStatus(event, 201)
  return {
    url: `${useConfig().editorUrl}/_auth?code=${code}`,
    expiresAt: isoDate(expiresAt),
    editor: {
      state: editor.state === 'running' ? 'running' : 'starting',
      startedAt: isoDateOrNull(editor.startedAt),
      lastActivityAt: isoDateOrNull(editor.lastActivityAt),
    },
  }
})
