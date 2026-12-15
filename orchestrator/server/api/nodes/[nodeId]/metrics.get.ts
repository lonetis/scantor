defineRouteMeta({
  openAPI: {
    tags: ['nodes'],
    operationId: 'getNodeMetrics',
    summary: 'Get the node metrics history of a node',
    description:
      'Admin only. The node metrics history of one node over a window (15m, 1h, 6h or 24h; default 1h), oldest first: CPU usage, load, memory, disk, host network rates, the CPU and memory of its workers and its active workers, each averaged over a time step (stepMs) so that a window has at most 180 points; null where no sample knew the value. The history covers SCANTOR_NODE_METRICS_RETENTION. While node metrics are read, nodes report at the live interval (SCANTOR_NODE_LIVE_STATUS_INTERVAL) for a minute.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    parameters: [
      { name: 'nodeId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
      { name: 'window', in: 'query', required: false, schema: { type: 'string', enum: ['15m', '1h', '6h', '24h'], default: '1h' } },
    ],
    responses: {
      200: {
        description: 'The history of the node',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['nodeId', 'window', 'stepMs', 'items'],
              properties: {
                nodeId: { type: 'string', format: 'uuid' },
                window: { type: 'string', enum: ['15m', '1h', '6h', '24h'] },
                stepMs: { type: 'integer', description: 'the time step each point averages' },
                items: { type: 'array', maxItems: 180, items: { $ref: '#/components/schemas/NodeMetricsPoint' } },
              },
            },
          },
        },
      },
      400: { description: 'Invalid query', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such node', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { nodeIdParams, nodeMetricsQuery } from '#shared/schemas/nodes'
import { getNodeMetrics } from '../../../services/nodes/admin'
import { requireAdmin } from '../../../utils/authz'
import { validateParams, validateQuery } from '../../../utils/zod'

export default defineEventHandler((event) => {
  requireAdmin(event)
  const { nodeId } = validateParams(event, nodeIdParams)
  return getNodeMetrics(nodeId, validateQuery(event, nodeMetricsQuery))
})
