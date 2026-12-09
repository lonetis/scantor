defineRouteMeta({
  openAPI: {
    tags: ['opt-outs'],
    operationId: 'getOptOutBlocklist',
    summary: 'Get the opt-out blocklist and its enforcement',
    description:
      'Admin only. The compiled blocklist every node enforces: its revision, the requiredRevision placement waits for in strict mode (the last revision that added addresses), the counts, the last compile and the last daily refresh (error when a compile kept the previous list), the number of pending opt-out requests (pendingRequests: one count, the cheap way to watch for new requests), the active refresh job, and per node whether it enforces the list (enforcing, whatever the mode), reports the newest revision (current) and its opt-out table (optOut: null when its daemon is too old to report one). gating tells whether placement and test runs currently wait for enforcing nodes (SCANTOR_OPT_OUT_ENFORCEMENT strict). prefixes=true adds the compiled prefixes and domains. Use it to see why workers stay pending with optOutNotApplied.',
    'x-scantor-scope': 'admin',
    'x-mcp': true,
    'x-admin-only': true,
    parameters: [
      { name: 'prefixes', in: 'query', required: false, description: 'Add the compiled lists.', schema: { type: 'boolean', default: false } },
    ],
    responses: {
      200: { description: 'The blocklist', content: { 'application/json': { schema: { $ref: '#/components/schemas/OptOutBlocklist' } } } },
      400: { description: 'Invalid query', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      401: { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { getOptOutBlocklistQuery } from '#shared/schemas/opt-outs'
import { getBlocklistStatus } from '../../services/opt-outs/blocklist'
import { requireAdmin } from '../../utils/authz'
import { useConfig } from '../../utils/config'
import { validateQuery } from '../../utils/zod'

export default defineEventHandler((event) => {
  requireAdmin(event)
  const query = validateQuery(event, getOptOutBlocklistQuery)
  return getBlocklistStatus(useConfig(), { prefixes: query.prefixes === true })
})
