import type { PublishedDisclaimer } from '#shared/types/disclaimer'
import type { AdminToolItem, InstanceInfo } from '#shared/types/instance'
import { TOOL_TARGETS, type RequestOrigin, type ToolTarget } from '#shared/utils/enums'
import { resolveMcpConfig, resolvePasskeyConfig } from './auth-policy'
import type { Config } from './config'
import type { UserPrincipal } from './principal'
import { TUNNEL_WAIT_MAX_SECONDS } from './tunnel'
import { clientImageTag, scantorVersion } from './version'

// `GET /api/info` (docs/api.md §4.1): everything instance-specific the SPA and the CLI need. Secrets are never
// part of it (security.md SEC-7).

export const WAIT_MAX_SECONDS = 120

export const TOOL_TITLES: Record<ToolTarget, string> = {
  rabbitmq: 'RabbitMQ management',
  'mongo-express': 'mongo-express',
  rustfs: 'RustFS console',
  traefik: 'Traefik dashboard',
}

/** The fixed Traefik tool hosts and paths of docs/auth.md §11. */
export const TOOL_PATHS: Record<ToolTarget, string> = {
  rabbitmq: '/',
  'mongo-express': '/',
  rustfs: '/rustfs/console/',
  traefik: '/dashboard/',
}

/** `<scheme>://<target>.<domain>[:<port>]<path>` with the scheme and port of SCANTOR_PUBLIC_URL. */
export function toolUrl(config: Pick<Config, 'publicUrl' | 'domain'>, target: ToolTarget): string | null {
  if (!config.domain) return null
  const publicUrl = new URL(config.publicUrl)
  const port = publicUrl.port ? `:${publicUrl.port}` : ''
  return `${publicUrl.protocol}//${target}.${config.domain}${port}${TOOL_PATHS[target]}`
}

/**
 * The info as seen through one origin: the MCP URL, MCP OAuth and passkeys follow the origin of the request; through
 * the tunnel URL the editor and presigned downloads are off and `wait` stays below Cloudflare's 125 s Proxy Read
 * Timeout. The admin tool links are the same for both origins: the UI sends admins to the public URL for them.
 * `disclaimer` is the published disclaimer page (services/disclaimer/settings.ts `publishedDisclaimer`), or null.
 */
export function buildInstanceInfo(
  config: Config,
  principal: UserPrincipal,
  origin: RequestOrigin = 'public',
  disclaimer: PublishedDisclaimer | null = null,
): InstanceInfo {
  const mcp = resolveMcpConfig(config, origin)
  const viaTunnel = origin === 'tunnel'
  const info: InstanceInfo = {
    version: scantorVersion,
    origin,
    publicUrl: config.publicUrl,
    tunnelUrl: config.tunnelUrl,
    disclaimer,
    editorUrl: config.editorUrl,
    mcpUrl: mcp.enabled ? mcp.resource : null,
    registryPublicHost: config.registryPublicHost,
    cliImage: `${config.imagePrefix}scantor:${clientImageTag(scantorVersion, config.imageTag)}`,
    features: {
      passkeys: resolvePasskeyConfig(config, origin).enabled,
      mcp: mcp.enabled,
      mcpOAuth: mcp.oauth,
      editor: config.components.includes('api') && !viaTunnel,
      downloads: !viaTunnel,
    },
    limits: {
      maxWorkersPerScan: config.maxWorkersPerScan,
      maxProcessesPerWorker: config.maxProcessesPerWorker,
      maxResultBytes: config.maxResultBytes,
      maxFileBytes: config.maxFileBytes,
      scanConfirmThreshold: config.scanConfirmThreshold,
      waitMaxSeconds: viaTunnel ? Math.min(WAIT_MAX_SECONDS, TUNNEL_WAIT_MAX_SECONDS) : WAIT_MAX_SECONDS,
    },
    user: { id: principal.user.id, role: principal.user.role },
  }
  if (principal.isAdmin) {
    const items: AdminToolItem[] = TOOL_TARGETS.map((target) => ({ target, title: TOOL_TITLES[target], url: toolUrl(config, target) }))
    info.adminTools = { enabled: config.domain !== null, items }
  }
  return info
}
