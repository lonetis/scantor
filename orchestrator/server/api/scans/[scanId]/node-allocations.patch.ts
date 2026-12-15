defineRouteMeta({
  openAPI: {
    tags: ['scans'],
    operationId: 'updateScanNodeAllocations',
    summary: 'Change the node allocations of a scan',
    description:
      'Admin only. Changes the node allocations and scan node limits of a creating, running or paused scan. Per node, workers is the node allocation (at least that many of the scan’s runners are kept on the node; they wait for it and never go elsewhere) and maxWorkers the scan node limit (never more of the scan’s runners on the node; 0 = none); the other runners float over the matching nodes as usual. Runners only: the scheduler ignores both. nodes are merged per node into the stored list: an omitted value keeps the stored one, null removes it, and a node left without both values is removed; replace: true replaces the whole list instead (nodes: [] then clears it). workers sets the scan’s workers in the same write. A node must exist, match the scan’s node selector and, once it reported them, the revision’s platform and Docker-in-Docker for privileged revisions; the allocations may sum to at most the scan’s workers, and a scan holds at most 64 nodes (400 validationFailed otherwise). Floating runners may join an allocation’s runners on its node unless a scan node limit keeps them off. Runners above a lowered limit drain like a scale-in, and so do the floating runners beyond workers minus the allocations when an allocation grows or moves; new runners fill the allocations. Lowering an allocation alone drains nothing: a scan node limit moves runners off a node. A change of workers also writes scan.scaled. 409 invalidState for other states or when the scan changed concurrently twice in a row.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    'x-destructive': true,
    parameters: [{ name: 'scanId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            minProperties: 1,
            properties: {
              nodes: {
                type: 'array',
                maxItems: 64,
                description: 'One entry per node, merged into the stored node allocations (or replacing them with replace: true)',
                items: { $ref: '#/components/schemas/NodeAllocationInput' },
              },
              workers: { type: 'integer', minimum: 1, description: 'Runner workers of the scan, set in the same write (≥ the allocations’ sum)' },
              replace: { type: 'boolean', description: 'Replace the whole list with nodes instead of merging' },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'The scan with its new node allocations', content: { 'application/json': { schema: { $ref: '#/components/schemas/Scan' } } } },
      400: { description: 'Invalid body, node or sum', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such scan', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'The scan is not creating, running or paused, or changed concurrently',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { scanIdParams, updateScanNodeAllocationsBody } from '#shared/schemas/scans'
import { updateScanNodeAllocations } from '../../../services/scans/node-allocations'
import { scanRepresentation } from '../../../services/scans/queries'
import { loadOwnedScan, requireAdmin } from '../../../utils/authz'
import { useConfig } from '../../../utils/config'
import { validateBody, validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireAdmin(event)
  const { scanId } = validateParams(event, scanIdParams)
  const scan = await loadOwnedScan(principal, scanId)
  const body = await validateBody(event, updateScanNodeAllocationsBody)
  return scanRepresentation(await updateScanNodeAllocations(scan, body, principal, useConfig()), principal)
})
