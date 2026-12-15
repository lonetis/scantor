defineRouteMeta({
  openAPI: {
    tags: ['nodes'],
    operationId: 'getNodeOverview',
    summary: 'Get the node overview',
    description:
      'Admin only. Everything the node canvas shows in one read: the master (version, health as GET /api/health reports it, the compose services of its Docker engine with state, health, CPU and memory, null when Docker cannot be read, and the id of the built-in node), every node (the built-in node first, then by name) with its Node representation including the daemon configuration and the latest node metrics, its node metrics history of the last 15 minutes, its active workers (at most 200, by scan, role and creation, with their latest CPU, memory and network usage) and the scans with workers or a node allocation on it, and the workers of active scans that wait for placement with their pending reasons. statusIntervalMs is the status interval the nodes use now: while node metrics are read, nodes report at the live interval (SCANTOR_NODE_LIVE_STATUS_INTERVAL) for a minute.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    responses: {
      200: { description: 'The node overview', content: { 'application/json': { schema: { $ref: '#/components/schemas/NodeOverview' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    $global: {
      components: {
        schemas: {
          NodeMetricsPoint: {
            type: 'object',
            description:
              'One point of the node metrics history: the average of the samples of one time step starting at `at`; null where no sample knew the value.',
            required: [
              'at',
              'cpuUsage',
              'load1',
              'memoryUsedBytes',
              'memoryTotalBytes',
              'diskUsedBytes',
              'diskTotalBytes',
              'rxBytesPerSec',
              'txBytesPerSec',
              'workersCpuCores',
              'workersMemoryBytes',
              'activeWorkers',
            ],
            properties: {
              at: { type: 'string', format: 'date-time' },
              cpuUsage: { type: ['number', 'null'], minimum: 0, maximum: 1 },
              load1: { type: ['number', 'null'] },
              memoryUsedBytes: { type: ['integer', 'null'] },
              memoryTotalBytes: { type: ['integer', 'null'] },
              diskUsedBytes: { type: ['integer', 'null'] },
              diskTotalBytes: { type: ['integer', 'null'] },
              rxBytesPerSec: { type: ['integer', 'null'], description: 'host network, received' },
              txBytesPerSec: { type: ['integer', 'null'], description: 'host network, sent' },
              workersCpuCores: { type: ['number', 'null'], description: 'CPU cores the worker containers used' },
              workersMemoryBytes: { type: ['integer', 'null'] },
              activeWorkers: { type: ['number', 'null'], description: 'active workers (assigned … draining) of the node' },
            },
          },
          WorkerMetrics: {
            type: 'object',
            description: 'The latest usage of a worker container as its node sampled it; a key is absent when the node could not measure it.',
            required: ['at'],
            properties: {
              at: { type: 'string', format: 'date-time' },
              cpuCores: { type: 'number' },
              memoryBytes: { type: 'integer', description: 'without reclaimable page cache' },
              memoryLimitBytes: { type: 'integer' },
              rxBytesPerSec: { type: 'number' },
              txBytesPerSec: { type: 'number' },
              pids: { type: 'integer' },
            },
          },
          NodeOverview: {
            type: 'object',
            description: 'The master, every node with its metrics, workers and scans, and the workers awaiting placement (getNodeOverview).',
            required: ['generatedAt', 'statusIntervalMs', 'master', 'nodes', 'pending'],
            properties: {
              generatedAt: { type: 'string', format: 'date-time' },
              statusIntervalMs: { type: 'integer', description: 'the status interval nodes use now (the live interval while node metrics are read)' },
              master: {
                type: 'object',
                required: ['version', 'health', 'services', 'builtInNodeId'],
                properties: {
                  version: { type: 'string' },
                  health: { $ref: '#/components/schemas/Health' },
                  services: {
                    type: ['array', 'null'],
                    description: 'the compose services of the master Docker engine (the orchestrator compose project); null when Docker cannot be read',
                    items: {
                      type: 'object',
                      required: ['name', 'state', 'health', 'cpuCores', 'memoryBytes'],
                      properties: {
                        name: { type: 'string', description: 'the compose service, for example mongo or rabbitmq' },
                        state: { type: 'string', description: 'the container state, for example running or exited; completed for a one-shot service that exited with code 0' },
                        health: { type: ['string', 'null'], description: 'healthy, unhealthy or starting; null without a healthcheck' },
                        cpuCores: { type: ['number', 'null'], description: 'null until a second sample of the container' },
                        memoryBytes: { type: ['integer', 'null'] },
                      },
                    },
                  },
                  builtInNodeId: { type: ['string', 'null'], format: 'uuid' },
                },
              },
              nodes: {
                type: 'array',
                description: 'the built-in node first, then by name',
                items: {
                  type: 'object',
                  required: ['node', 'history', 'workers', 'workersOmitted', 'scans'],
                  properties: {
                    node: { $ref: '#/components/schemas/Node' },
                    history: {
                      type: 'array',
                      maxItems: 90,
                      description: 'the last 15 minutes, oldest first',
                      items: { $ref: '#/components/schemas/NodeMetricsPoint' },
                    },
                    workers: {
                      type: 'array',
                      maxItems: 200,
                      description: 'active workers (assigned … draining) by scan, role and creation',
                      items: {
                        type: 'object',
                        required: ['id', 'scanId', 'role', 'state', 'processes', 'startedAt', 'metrics'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          scanId: { type: 'string', format: 'uuid' },
                          role: { type: 'string', enum: ['scheduler', 'runner'] },
                          state: { type: 'string', enum: ['assigned', 'pulling', 'starting', 'running', 'backoff', 'draining'] },
                          processes: {
                            type: 'object',
                            required: ['desired', 'assigned', 'running'],
                            properties: { desired: { type: 'integer' }, assigned: { type: 'integer' }, running: { type: ['integer', 'null'] } },
                          },
                          startedAt: { type: ['string', 'null'], format: 'date-time' },
                          metrics: { anyOf: [{ $ref: '#/components/schemas/WorkerMetrics' }, { type: 'null' }] },
                        },
                      },
                    },
                    workersOmitted: { type: 'integer', description: 'active workers beyond the listed ones' },
                    scans: {
                      type: 'array',
                      description: 'scans with an active worker on the node or a node allocation for it',
                      items: {
                        type: 'object',
                        required: ['id', 'name', 'state', 'workers', 'runners', 'schedulers', 'allocation'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          name: { type: ['string', 'null'] },
                          state: { type: 'string', enum: ['creating', 'running', 'paused', 'completed', 'failed', 'cancelled', 'deleting', 'deleted'] },
                          workers: { type: 'integer', description: 'settings.workers of the scan' },
                          runners: { type: 'integer', description: 'its runners on this node in states assigned … backoff' },
                          schedulers: { type: 'integer', description: 'its schedulers on this node in states assigned … backoff' },
                          allocation: {
                            type: ['object', 'null'],
                            description: 'the node allocation (workers) and scan node limit (maxWorkers) of the scan for this node; null without',
                            required: ['workers', 'maxWorkers'],
                            properties: { workers: { type: ['integer', 'null'] }, maxWorkers: { type: ['integer', 'null'] } },
                          },
                        },
                      },
                    },
                  },
                },
              },
              pending: {
                type: 'object',
                description: 'the workers of active scans that wait for placement',
                required: ['workers', 'scans'],
                properties: {
                  workers: { type: 'integer' },
                  scans: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['id', 'name', 'workers', 'reasons'],
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        name: { type: ['string', 'null'] },
                        workers: { type: 'integer' },
                        reasons: { type: 'object', additionalProperties: { type: 'integer' }, description: 'pending workers per pending reason' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { getNodeOverview } from '../../services/nodes/overview'
import { requireAdmin } from '../../utils/authz'
import { useConfig } from '../../utils/config'

export default defineEventHandler((event) => {
  requireAdmin(event)
  const config = useConfig()
  return getNodeOverview({ nodeStatusIntervalMs: config.nodeStatusIntervalMs, nodeLiveStatusIntervalMs: config.nodeLiveStatusIntervalMs })
})
