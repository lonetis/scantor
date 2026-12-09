import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { type Config, useConfig } from './config'
import type Docker from 'dockerode'
import { SANDBOX_NETWORK, SCRIPTS_NETWORK, useDocker } from './docker'
import { stripIpv4Mapped } from './internal-auth'
import { type Logger, useLogger } from './logger'
import { TUNNEL_PROXY_HOST } from './tunnel'

/*
 * Trusted reverse proxies (docs/auth.md §4.3, security.md AUTH-6). With SCANTOR_TRUST_PROXY=true, X-Forwarded-For
 * counts only on a connection whose socket peer is one of SCANTOR_TRUSTED_PROXIES: IP addresses, CIDR ranges and
 * host names. Every other peer is the client itself, so code on `scantor-sandbox` (master workers, editor terminals)
 * or `scantor-scripts` (script runs) that talks to orchestrator:3000 directly cannot pick its own client IP.
 *
 * Host names (the compose service `traefik`) are resolved again every REFRESH_MS and, at most every MISS_REFRESH_MS,
 * after a forwarded request from an unknown peer, because a restarted Traefik can get another address. Addresses in
 * the subnets of scantor-sandbox and scantor-scripts (UNTRUSTED_NETWORKS) are never trusted, whatever the list says.
 * The check itself is synchronous.
 *
 * While SCANTOR_TUNNEL_URL or SCANTOR_DISCLAIMER_URL is set, the tunnel's compose service `cloudflared` is a trusted
 * proxy too, whatever SCANTOR_TRUST_PROXY says (the disclaimer listener keys its limits on the client address the tunnel
 * forwards, security.md TUN-9, DSC-7), and utils/tunnel.ts asks the same resolver whether a socket peer is cloudflared.
 * Its name counts only at addresses on a network the orchestrator is attached to (the subnet of one of its own
 * interfaces: `scantor-tunnel` in compose): while no container answers to it, Docker's DNS forwards the name to the
 * host's resolvers, and a LAN host called `cloudflared` must not become the tunnel's peer.
 *
 * The same refresh loads the subnets of the network `scantor-tunnel` (TUNNEL_NETWORK), which only cloudflared and the
 * orchestrator join: with a disclaimer URL but no tunnel URL, utils/tunnel.ts refuses every peer in them on the
 * dashboard listener, so a stale cached cloudflared address (a recreated container) still fails closed (TUN-9). The
 * disclaimer listener asks the same instance whether a peer lies in UNTRUSTED_NETWORKS (isUntrustedPeer, DSC-5), so
 * one refresh serves every check of these subnets.
 */

export const REFRESH_MS = 30_000
export const MISS_REFRESH_MS = 5_000
/** The network of the Cloudflare Tunnel: only cloudflared and the orchestrator join it (docs/security.md TUN-6). */
export const TUNNEL_NETWORK = 'scantor-tunnel'

/** Answers whether a socket peer address is a trusted reverse proxy. */
export type ProxyTrust = (peer: string) => boolean

export const TRUST_NO_PROXY: ProxyTrust = () => false

export interface TrustedProxySource {
  /** Every address of a host name (an empty list when it does not resolve). */
  resolve(host: string): Promise<string[]>
  /** The CIDR ranges that are never trusted (the subnets of UNTRUSTED_NETWORKS); [] when none of them exists. */
  untrustedSubnets(): Promise<string[]>
  /**
   * The gateway addresses of UNTRUSTED_NETWORKS. A peer at a gateway is the host, not a container: Docker's port
   * publishing (docker-proxy, Docker Desktop) hands visitors of a published port to the orchestrator from there.
   */
  untrustedGateways?(): Promise<string[]>
  /** The CIDR ranges of TUNNEL_NETWORK; [] when it does not exist. */
  tunnelSubnets(): Promise<string[]>
  /** The CIDR ranges of this process's own non-loopback network interfaces: the networks it is attached to. */
  attachedSubnets(): string[]
}

type Family = 'ipv4' | 'ipv6'

function familyOf(address: string): Family | null {
  const version = isIP(address)
  return version === 4 ? 'ipv4' : version === 6 ? 'ipv6' : null
}

function addRange(list: BlockList, entry: string): boolean {
  const slash = entry.indexOf('/')
  const address = slash === -1 ? entry : entry.slice(0, slash)
  const family = familyOf(address)
  if (!family) return false
  if (slash === -1) list.addAddress(address, family)
  else list.addSubnet(address, Number(entry.slice(slash + 1)), family)
  return true
}

export class TrustedProxies {
  private readonly ranges = new BlockList()
  private readonly hosts: string[] = []
  private readonly byHost = new Map<string, string[]>()
  private resolved = new Set<string>()
  private excluded = new BlockList()
  private gateways = new Set<string>()
  private tunnelNetwork: BlockList | null = null
  private refreshing: Promise<void> | null = null
  private lastRefresh = Number.NEGATIVE_INFINITY
  private readonly failures = new Map<string, string>()

  constructor(
    entries: readonly string[],
    private readonly source: TrustedProxySource,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    for (const entry of entries) {
      if (!addRange(this.ranges, entry)) this.hosts.push(entry)
    }
  }

  /** The synchronous check of the request path; an unknown peer schedules a refresh of the host names. */
  readonly isTrusted: ProxyTrust = (peer) => {
    const address = stripIpv4Mapped(peer)
    const family = familyOf(address)
    if (!family || this.excluded.check(address, family)) return false
    if (this.resolved.has(address) || this.ranges.check(address, family)) return true
    if (this.now() - this.lastRefresh >= MISS_REFRESH_MS) void this.refresh()
    return false
  }

  /**
   * Whether a socket peer is one of the addresses of the host name `host` (one of the entries). A miss schedules a
   * refresh only with `refreshOnMiss`, so a check that runs on every request causes no lookups of its own.
   */
  isHostPeer(host: string, peer: string, refreshOnMiss = false): boolean {
    const address = stripIpv4Mapped(peer)
    const family = familyOf(address)
    if (!family || this.excluded.check(address, family)) return false
    if (this.byHost.get(host)?.includes(address)) return true
    if (refreshOnMiss && this.now() - this.lastRefresh >= MISS_REFRESH_MS) void this.refresh()
    return false
  }

  /**
   * Whether a socket peer lies in a subnet of UNTRUSTED_NETWORKS (scantor-sandbox, scantor-scripts): a peer that runs
   * platform code, which the disclaimer listener refuses (security.md DSC-5). False before the subnets were first
   * loaded (the listener's submission limits still apply); a failed load keeps the previous subnets.
   */
  isUntrustedPeer(peer: string | undefined): boolean {
    if (!peer) return false
    const address = stripIpv4Mapped(peer)
    const family = familyOf(address)
    return family !== null && !this.gateways.has(address) && this.excluded.check(address, family)
  }

  /** Whether a socket peer lies in a subnet of TUNNEL_NETWORK; false before its subnets were first loaded. */
  isTunnelNetworkPeer(peer: string): boolean {
    const address = stripIpv4Mapped(peer)
    const family = familyOf(address)
    return family !== null && this.tunnelNetwork !== null && this.tunnelNetwork.check(address, family)
  }

  /**
   * Resolves the host names and loads the untrusted and tunnel subnets again; concurrent calls share one refresh. Never
   * throws.
   */
  refresh(): Promise<void> {
    this.refreshing ??= this.load().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private async load(): Promise<void> {
    this.lastRefresh = this.now()
    const excluded = await this.attempt('untrusted subnets', () => this.source.untrustedSubnets())
    if (excluded) {
      const list = new BlockList()
      for (const subnet of excluded) addRange(list, subnet)
      this.excluded = list
    }
    const gateways = await this.attempt('untrusted gateways', async () => (await this.source.untrustedGateways?.()) ?? [])
    if (gateways) this.gateways = new Set(gateways.map(stripIpv4Mapped))
    const tunnel = await this.attempt('tunnel subnets', () => this.source.tunnelSubnets())
    if (tunnel) {
      const list = new BlockList()
      for (const subnet of tunnel) addRange(list, subnet)
      this.tunnelNetwork = list
    }
    // A failed lookup keeps the host's previous addresses; a host that does not resolve has none. cloudflared keeps
    // only its addresses on an attached network (the operator's entries may name proxies elsewhere).
    const attached = new BlockList()
    for (const subnet of this.source.attachedSubnets()) addRange(attached, subnet)
    const isAttached = (address: string) => {
      const family = familyOf(address)
      return family !== null && attached.check(address, family)
    }
    for (const host of this.hosts) {
      const addresses = await this.attempt(host, () => this.source.resolve(host))
      if (!addresses) continue
      const normalised = addresses.map(stripIpv4Mapped)
      this.byHost.set(host, host === TUNNEL_PROXY_HOST ? normalised.filter(isAttached) : normalised)
    }
    this.resolved = new Set([...this.byHost.values()].flat())
  }

  /** Runs one lookup; logs a failure once until the lookup works again, and returns null on failure. */
  private async attempt<T>(what: string, run: () => Promise<T>): Promise<T | null> {
    try {
      const result = await run()
      if (this.failures.delete(what)) this.log.info('trusted proxy lookup works again', { lookup: what })
      return result
    } catch (error) {
      const message = (error as Error).message
      if (this.failures.get(what) !== message) {
        this.failures.set(what, message)
        this.log.warn('trusted proxy lookup failed; keeping the previous result', { lookup: what, err: error })
      }
      return null
    }
  }
}

function isStatus(error: unknown, status: number): boolean {
  return (error as { statusCode?: number } | null)?.statusCode === status
}

/** The networks whose containers run user code with direct access to orchestrator:3000: never trusted proxies. */
export const UNTRUSTED_NETWORKS = [SANDBOX_NETWORK, SCRIPTS_NETWORK] as const

/** The union of the IPAM subnets of `networks`; a network that does not exist (404) contributes nothing. */
export async function networkSubnets(docker: Pick<Docker, 'getNetwork'>, networks: readonly string[]): Promise<string[]> {
  const subnets = await Promise.all(
    networks.map(async (name) => {
      try {
        const network = await docker.getNetwork(name).inspect()
        return ((network.IPAM?.Config ?? []) as { Subnet?: string }[]).flatMap((config) => (config.Subnet ? [config.Subnet] : []))
      } catch (error) {
        if (isStatus(error, 404)) return []
        throw error
      }
    }),
  )
  return [...new Set(subnets.flat())]
}

/** The IPAM gateway addresses of `networks`; a network that does not exist (404) contributes nothing. */
export async function networkGateways(docker: Pick<Docker, 'getNetwork'>, networks: readonly string[]): Promise<string[]> {
  const gateways = await Promise.all(
    networks.map(async (name) => {
      try {
        const network = await docker.getNetwork(name).inspect()
        return ((network.IPAM?.Config ?? []) as { Gateway?: string }[]).flatMap((config) => (config.Gateway ? [config.Gateway] : []))
      } catch (error) {
        if (isStatus(error, 404)) return []
        throw error
      }
    }),
  )
  return [...new Set(gateways.flat())]
}

/** DNS through the system resolver (Docker's embedded DNS in compose) and the IPAM subnets of UNTRUSTED_NETWORKS. */
export const systemProxySource: TrustedProxySource = {
  async resolve(host) {
    try {
      return (await lookup(host, { all: true })).map((entry) => entry.address)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOTFOUND' || code === 'ENODATA') return []
      throw error
    }
  },
  untrustedSubnets: () => networkSubnets(useDocker(), UNTRUSTED_NETWORKS),
  untrustedGateways: () => networkGateways(useDocker(), UNTRUSTED_NETWORKS),
  tunnelSubnets: () => networkSubnets(useDocker(), [TUNNEL_NETWORK]),
  attachedSubnets: () => attachedSubnetsOf(networkInterfaces()),
}

/** The CIDR ranges of network interfaces, without loopback and IPv6 link-local ones (a zone, not a network). */
export function attachedSubnetsOf(interfaces: ReturnType<typeof networkInterfaces>): string[] {
  return Object.values(interfaces)
    .flatMap((entries) => entries ?? [])
    .filter((entry) => !entry.internal && entry.cidr !== null && !(entry.family === 'IPv6' && entry.scopeid !== 0))
    .map((entry) => entry.cidr!)
}

/** Whether the Cloudflare Tunnel can be in use: a tunnel URL, or a disclaimer URL the tunnel may serve (TUN-9). */
function tunnelConfigured(config: Pick<Config, 'tunnelUrl' | 'disclaimerUrl'>): boolean {
  return config.tunnelUrl !== null || config.disclaimerUrl !== null
}

/**
 * The trusted proxy entries: SCANTOR_TRUSTED_PROXIES with SCANTOR_TRUST_PROXY=true, plus cloudflared with a tunnel URL or
 * a disclaimer URL.
 */
export function trustedProxyEntries(config: Pick<Config, 'trustProxy' | 'trustedProxies' | 'tunnelUrl' | 'disclaimerUrl'>): string[] {
  return [...new Set([...(config.trustProxy ? config.trustedProxies : []), ...(tunnelConfigured(config) ? [TUNNEL_PROXY_HOST] : [])])]
}

let instance: TrustedProxies | null = null

/** The process-wide trusted proxies, or null when SCANTOR_TRUST_PROXY=false and neither a tunnel nor a disclaimer URL is set. */
export function useTrustedProxies(): TrustedProxies | null {
  const config = useConfig()
  if (!config.trustProxy && !tunnelConfigured(config)) return null
  instance ??= new TrustedProxies(trustedProxyEntries(config), systemProxySource, useLogger('trusted-proxy'))
  return instance
}

/** The check that computeClientIp needs: no proxy at all without SCANTOR_TRUST_PROXY=true, a tunnel or a disclaimer URL. */
export function proxyTrust(): ProxyTrust {
  return useTrustedProxies()?.isTrusted ?? TRUST_NO_PROXY
}
