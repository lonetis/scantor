defineRouteMeta({
  openAPI: {
    tags: ['disclaimer'],
    operationId: 'previewDisclaimer',
    summary: 'Preview disclaimer content',
    description:
      'Admin only. Renders unsaved disclaimer content with the renderer of the public page and returns the complete HTML document, without saving anything: {{visitorIp}} becomes your client address, {{disclaimerUrl}} the configured SCANTOR_DISCLAIMER_URL (https://disclaimer.invalid without one), and {{optOutForm}} the opt-out form as on the live page.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    'x-read-only': true,
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['format', 'title', 'content'],
            properties: {
              format: { type: 'string', enum: ['markdown', 'html'] },
              title: { type: 'string', maxLength: 200 },
              content: { type: 'string', description: 'at most 128 KiB (UTF-8)' },
            },
          },
        },
      },
    },
    responses: {
      200: {
        description: 'The rendered page',
        content: {
          'application/json': {
            schema: { type: 'object', required: ['html'], properties: { html: { type: 'string', description: 'the complete HTML document' } } },
          },
        },
      },
      400: { description: 'Invalid body', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { previewDisclaimerBody } from '#shared/schemas/disclaimer'
import { previewDisclaimer } from '../../services/disclaimer/settings'
import { requireAdmin } from '../../utils/authz'
import { validateBody } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  requireAdmin(event)
  const body = await validateBody(event, previewDisclaimerBody)
  return previewDisclaimer(body, (event.context.clientIp as string | undefined) ?? 'unknown')
})
