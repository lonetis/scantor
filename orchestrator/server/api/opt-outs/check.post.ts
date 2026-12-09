defineRouteMeta({
  openAPI: {
    tags: ['opt-outs'],
    operationId: 'checkOptOut',
    summary: 'Check whether a target is opted out',
    description:
      'Admin only, without side effects. Tells whether a target is covered by the opt-out list and which opt-outs cover it: an IP address or a CIDR range against the compiled blocklist the nodes enforce (covered: the address, or the whole range, is blocked; matches: the opt-outs whose ranges, resolved domain addresses or announced prefixes overlap it), a domain against the domain opt-outs (the node resolvers refuse it and its subdomains), an AS number by value. The target is parsed like createOptOut’s (400 with the reason).',
    'x-scantor-scope': 'admin',
    'x-mcp': true,
    'x-admin-only': true,
    'x-read-only': true,
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['target'],
            properties: { target: { type: 'string', maxLength: 300, description: 'an IP address, a CIDR range, a domain or an AS number (AS64500)' } },
          },
        },
      },
    },
    responses: {
      200: { description: 'The verdict', content: { 'application/json': { schema: { $ref: '#/components/schemas/OptOutCheck' } } } },
      400: { description: 'Invalid target', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      401: { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { checkOptOutBody } from '#shared/schemas/opt-outs'
import { checkOptOut } from '../../services/opt-outs/check'
import { requireAdmin } from '../../utils/authz'
import { validateBody } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  requireAdmin(event)
  return checkOptOut((await validateBody(event, checkOptOutBody)).target)
})
