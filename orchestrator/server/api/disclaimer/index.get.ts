defineRouteMeta({
  openAPI: {
    tags: ['disclaimer'],
    operationId: 'getDisclaimer',
    summary: 'Get the disclaimer page',
    description:
      'Admin only. Returns the disclaimer content of the master’s one public page: format (markdown or html), title, content with its placeholders {{optOutForm}}, {{disclaimerUrl}} and {{visitorIp}}, whether the page is enabled, and its revision (0 before the first save). url is SCANTOR_DISCLAIMER_URL (null without one). published is true while the URL is set, the page is enabled and the content is not empty; formActive is true while it is published and the content contains {{optOutForm}} (only then are opt-out requests accepted). Read fresh: pass its revision to updateDisclaimer so a concurrent change is not overwritten. title and content are written by admins.',
    'x-scantor-scope': 'admin',
    'x-mcp': true,
    'x-admin-only': true,
    responses: {
      200: { description: 'The disclaimer page', content: { 'application/json': { schema: { $ref: '#/components/schemas/Disclaimer' } } } },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    $global: {
      components: {
        schemas: {
          Disclaimer: {
            type: 'object',
            required: ['url', 'enabled', 'format', 'title', 'content', 'revision', 'published', 'formActive', 'updatedAt', 'updatedBy'],
            properties: {
              url: { type: ['string', 'null'], description: 'SCANTOR_DISCLAIMER_URL; null without one' },
              enabled: { type: 'boolean' },
              format: { type: 'string', enum: ['markdown', 'html'] },
              title: { type: 'string', maxLength: 200, description: 'the page title of the markdown layout' },
              content: {
                type: 'string',
                description: 'Markdown or HTML with the placeholders {{optOutForm}}, {{disclaimerUrl}} and {{visitorIp}}; at most 128 KiB',
              },
              revision: { type: 'integer', minimum: 0, description: '0 before the first save; +1 per save' },
              published: { type: 'boolean', description: 'url set, enabled and content not empty' },
              formActive: { type: 'boolean', description: 'published and the content contains {{optOutForm}}' },
              updatedAt: { type: ['string', 'null'], format: 'date-time' },
              updatedBy: { type: ['string', 'null'], description: 'the admin who saved last' },
            },
          },
        },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { loadDisclaimerState, toApiDisclaimer } from '../../services/disclaimer/settings'
import { requireAdmin } from '../../utils/authz'

export default defineEventHandler(async (event) => {
  requireAdmin(event)
  return toApiDisclaimer(await loadDisclaimerState({ fresh: true }))
})
