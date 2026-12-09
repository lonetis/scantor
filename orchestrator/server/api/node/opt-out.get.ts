defineRouteMeta({
  openAPI: {
    tags: ['node'],
    operationId: 'getNodeOptOut',
    summary: 'Fetch the opt-out blocklist',
    description:
      'Called by the node daemon when the optOut descriptor of an assignments response names a revision it does not hold. Returns the complete compiled blocklist: aggregated IPv4 and IPv6 prefixes (canonical CIDRs, always with a length, sorted by address) for the nftables table on the worker networks, and the domains (sorted, lowercase) the node resolver refuses. ETag carries the sha256 for information; the request is never answered 304. Revision 0 and empty lists before the first compile. Requires the instance lease (X-Scantor-Instance-Id), else 409 nodeInstanceConflict.',
    'x-scantor-scope': 'node',
    'x-mcp': false,
    parameters: [{ name: 'X-Scantor-Instance-Id', in: 'header', required: true, schema: { type: 'string' } }],
    responses: {
      200: {
        description: 'The complete blocklist',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['serverTime', 'revision', 'sha256', 'v4', 'v6', 'domains'],
              properties: {
                serverTime: { type: 'integer' },
                revision: { type: 'integer', minimum: 0 },
                sha256: { type: 'string', description: 'lowercase hex SHA-256 of JSON.stringify({v4, v6, domains})' },
                v4: { type: 'array', items: { type: 'string' } },
                v6: { type: 'array', items: { type: 'string' } },
                domains: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      401: { description: 'Unknown or revoked node token', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: { description: 'nodeInstanceConflict', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      426: { description: 'incompatibleVersion', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, getRequestHeader, setResponseHeader } from 'h3'
import { INSTANCE_ID_HEADER, requireLeaseHolder } from '../../services/nodes/hello'
import { nodeOptOutList } from '../../services/opt-outs/blocklist'
import { requireNode } from '../../utils/authz'
import { useConfig } from '../../utils/config'

export default defineEventHandler(async (event) => {
  const principal = requireNode(event)
  await requireLeaseHolder(principal, getRequestHeader(event, INSTANCE_ID_HEADER), useConfig().nodeOfflineAfterMs)
  const list = await nodeOptOutList()
  // Informational only: the daemon fetches by revision and never sends If-None-Match.
  setResponseHeader(event, 'etag', `"${list.sha256}"`)
  setResponseHeader(event, 'cache-control', 'no-store')
  return { serverTime: Date.now(), ...list }
})
