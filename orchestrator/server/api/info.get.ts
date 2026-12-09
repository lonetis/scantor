defineRouteMeta({
  openAPI: {
    tags: ['instance'],
    operationId: 'getInstanceInfo',
    summary: 'Get instance information',
    description:
      'Returns the instance-specific settings a client needs: version, the origin of the request (public or tunnel), public, tunnel, editor and MCP URLs, the published disclaimer page (its URL and whether its opt-out form accepts requests; null while no page is published), the registry host, the CLI image, enabled features, platform limits and the caller. The MCP URL, features and limits follow the origin of the request. Admins also get the admin tool links. Never contains secrets.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    responses: {
      200: { description: 'Instance information', content: { 'application/json': { schema: { $ref: '#/components/schemas/InstanceInfo' } } } },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    $global: {
      components: {
        schemas: {
          InstanceInfo: {
            type: 'object',
            required: [
              'version',
              'origin',
              'publicUrl',
              'tunnelUrl',
              'disclaimer',
              'editorUrl',
              'mcpUrl',
              'registryPublicHost',
              'cliImage',
              'features',
              'limits',
              'user',
            ],
            properties: {
              version: { type: 'string' },
              origin: { type: 'string', enum: ['public', 'tunnel'] },
              publicUrl: { type: 'string' },
              tunnelUrl: { type: ['string', 'null'] },
              disclaimer: {
                type: ['object', 'null'],
                description: 'the published disclaimer page (SCANTOR_DISCLAIMER_URL, enabled, with content), or null',
                required: ['url', 'formActive'],
                properties: {
                  url: { type: 'string', description: 'SCANTOR_DISCLAIMER_URL' },
                  formActive: { type: 'boolean', description: 'the content contains {{optOutForm}}: the page accepts opt-out requests' },
                },
              },
              editorUrl: { type: 'string' },
              mcpUrl: { type: ['string', 'null'] },
              registryPublicHost: { type: 'string' },
              cliImage: { type: 'string' },
              features: {
                type: 'object',
                properties: {
                  passkeys: { type: 'boolean' },
                  mcp: { type: 'boolean' },
                  mcpOAuth: { type: 'boolean' },
                  editor: { type: 'boolean' },
                  downloads: { type: 'boolean' },
                },
              },
              limits: {
                type: 'object',
                properties: {
                  maxWorkersPerScan: { type: 'integer' },
                  maxProcessesPerWorker: { type: 'integer' },
                  maxResultBytes: { type: 'integer' },
                  maxFileBytes: { type: 'integer' },
                  scanConfirmThreshold: { type: 'integer' },
                  waitMaxSeconds: { type: 'integer' },
                },
              },
              user: { type: 'object', properties: { id: { type: 'string' }, role: { type: 'string', enum: ['admin', 'user'] } } },
              adminTools: {
                type: 'object',
                properties: {
                  enabled: { type: 'boolean' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        target: { type: 'string', enum: ['rabbitmq', 'mongo-express', 'rustfs', 'traefik'] },
                        title: { type: 'string' },
                        url: { type: ['string', 'null'] },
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
import { publishedDisclaimer } from '../services/disclaimer/settings'
import { requireUser } from '../utils/authz'
import { useConfig } from '../utils/config'
import { buildInstanceInfo } from '../utils/instance-info'
import { requestOriginOf } from '../utils/tunnel'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  return buildInstanceInfo(useConfig(), principal, requestOriginOf(event), await publishedDisclaimer())
})
