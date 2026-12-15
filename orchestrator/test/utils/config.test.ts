import { describe, expect, it } from 'vitest'
import { analyticsUserEnabled, CONFIG_VARIABLES, ConfigError, parseConfig } from '../../server/utils/config'
import { envExample } from '../helpers/repo'

describe('parseConfig', () => {
  it('reads only variables documented in .env.example', () => {
    const documented = new Set(Object.keys(envExample()))
    const missing = CONFIG_VARIABLES.filter((name) => !documented.has(name))
    expect(missing).toEqual([])
  })

  it('uses the .env.example defaults for unset variables', () => {
    const example = envExample()
    const fromExample = Object.fromEntries(CONFIG_VARIABLES.map((name) => [name, example[name]]))
    const { config: defaults, warnings } = parseConfig({})
    expect(warnings).toEqual([])
    expect(parseConfig(fromExample).config).toEqual(defaults)
  })

  it('parses the value syntax of docs/architecture.md §10', () => {
    const { config } = parseConfig({
      SCANTOR_PUBLIC_URL: 'https://scantor.example.com/',
      SCANTOR_EDITOR_URL: 'https://editor.scantor.example.com',
      SCANTOR_COMPONENTS: ' api , reconciler,api ',
      SCANTOR_QUERY_MAX_TIME: '1m30s',
      SCANTOR_MAX_REQUEST_BYTES: '2MiB',
      SCANTOR_TRUST_PROXY: 'true',
      SCANTOR_TRUSTED_PROXIES: 'Traefik, 10.0.0.0/8 ,fd00::/8,192.0.2.1,traefik',
      SCANTOR_WORKER_CAP_ADD: '',
      SCANTOR_MCP_ALLOWED_REDIRECT_ORIGINS: 'https://app.example.com, https://other.example.com/',
      SCANTOR_AMQP_PUBLIC_URL: 'amqps://amqp.example.com:443',
      SCANTOR_DOMAIN: 'Scantor.Example.com',
      SCANTOR_DASHBOARD_SUBDOMAIN: ' Dash ',
      SCANTOR_CA_CERT: '-----BEGIN CERTIFICATE-----\\nMIIB\\n-----END CERTIFICATE-----',
      SCANTOR_ALLOW_INSECURE_TRANSPORT: 'true',
    })
    expect(config.publicUrl).toBe('https://scantor.example.com')
    expect(config.editorUrl).toBe('https://editor.scantor.example.com')
    expect(config.components).toEqual(['api', 'reconciler'])
    expect(config.queryMaxTimeMs).toBe(90_000)
    expect(config.maxRequestBytes).toBe(2 * 1024 ** 2)
    expect(config.trustProxy).toBe(true)
    expect(config.trustedProxies).toEqual(['traefik', '10.0.0.0/8', 'fd00::/8', '192.0.2.1'])
    expect(config.workerCapAdd).toEqual([])
    expect(config.mcpAllowedRedirectOrigins).toEqual(['https://app.example.com', 'https://other.example.com'])
    expect(config.amqpPublicUrl).toBe('amqps://amqp.example.com:443')
    expect(config.domain).toBe('scantor.example.com')
    expect(config.dashboardSubdomain).toBe('dash')
    expect(config.caCert).toBe('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----')
    expect(config.allowInsecureTransport).toBe(true)
    expect(config.adminEmail).toBeNull()
  })

  it.each([
    ['SCANTOR_PUBLIC_URL', 'not a url'],
    ['SCANTOR_PUBLIC_URL', 'https://scantor.example.com/app'],
    ['SCANTOR_PUBLIC_URL', 'https://user:pw@scantor.example.com'],
    ['SCANTOR_PUBLIC_URL', 'ftp://scantor.example.com'],
    ['SCANTOR_EDITOR_URL', 'https://editor.example.com/?x=1'],
    ['SCANTOR_BIND_ADDRESS', 'localhost'],
    ['SCANTOR_ADMIN_BIND_ADDRESS', '127.0.0'],
    ['SCANTOR_TRUST_PROXY', 'yes'],
    ['SCANTOR_TRUSTED_PROXIES', 'traefik, not a host!'],
    ['SCANTOR_TRUSTED_PROXIES', '10.0.0.0/33'],
    ['SCANTOR_TRUSTED_PROXIES', 'fd00::/129'],
    ['SCANTOR_TRUSTED_PROXIES', 'traefik/8'],
    ['SCANTOR_ALLOW_INSECURE_DEFAULTS', '1'],
    ['SCANTOR_ALLOW_INSECURE_TRANSPORT', 'yes'],
    ['SCANTOR_ALLOW_UNISOLATED_NETWORKS', 'on'],
    ['SCANTOR_DASHBOARD_SUBDOMAIN', 'editor'],
    ['SCANTOR_DASHBOARD_SUBDOMAIN', 'disclaimer'],
    ['SCANTOR_DASHBOARD_SUBDOMAIN', 'mongo-express'],
    ['SCANTOR_DASHBOARD_SUBDOMAIN', 'dash.board'],
    ['SCANTOR_DASHBOARD_SUBDOMAIN', '-dash'],
    ['SCANTOR_GIT_ALLOW_PRIVATE', 'TRUE'],
    ['SCANTOR_MONGO_EXPRESS_READONLY', 'True'],
    ['SCANTOR_PASSKEY_RP_ID', 'not a host!'],
    ['SCANTOR_MCP_ALLOWED_REDIRECT_ORIGINS', 'http://app.example.com'],
    ['SCANTOR_MCP_ALLOWED_REDIRECT_ORIGINS', 'https://app.example.com/callback'],
    ['SCANTOR_COMPONENTS', 'api,scheduler'],
    ['SCANTOR_COMPONENTS', ''],
    ['SCANTOR_WORKER_CAP_ADD', 'SYS_ADMIN'],
    ['SCANTOR_SECRET', ''],
    ['SCANTOR_CA_CERT', 'not a certificate'],
    ['SCANTOR_AMQP_INTERNAL_URL', 'amqp://rabbitmq:5672/scantor'],
    ['SCANTOR_REGISTRY_PUBLIC_HOST', 'https://registry.example.com'],
    ['SCANTOR_WORKSPACES_DATA', 'my-volume'],
    ['SCANTOR_WORKSPACES_DATA', 'data/workspaces'],
    ['SCANTOR_WORKSPACES_DATA', '/mnt/../etc'],
    ['SCANTOR_EDITOR_HOME_DATA', '/'],
    ['SCANTOR_DISCLAIMER_URL', 'https://disclaimer.example.com/opt-out'],
    ['SCANTOR_DISCLAIMER_URL', 'ftp://disclaimer.example.com'],
    ['SCANTOR_OPT_OUT_ENFORCEMENT', 'warn'],
    ['SCANTOR_OPT_OUT_ENFORCEMENT', 'besteffort'],
  ])('aborts on an invalid security-relevant value: %s=%j', (variable, value) => {
    let error: unknown
    try {
      parseConfig({ [variable]: value })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(ConfigError)
    expect((error as ConfigError).issues.map((issue) => issue.variable)).toContain(variable)
    expect((error as ConfigError).message).not.toContain(value === '' ? '\u0000' : `=${value}`)
  })

  it.each([
    ['SCANTOR_QUERY_MAX_TIME', '30', 'queryMaxTimeMs', 30_000],
    ['SCANTOR_MAX_REQUEST_BYTES', '10MB', 'maxRequestBytes', 10 * 1024 ** 2],
    ['SCANTOR_LOG_LEVEL', 'verbose', 'logLevel', 'info'],
    ['SCANTOR_BUILD_CONCURRENCY', '0', 'buildConcurrency', 2],
    ['SCANTOR_BREAKER_RATIO', '1.5', 'breakerRatio', 0.95],
    ['SCANTOR_EDITOR_API_KEY_TTL', '7d', 'editorApiKeyTtlMs', 168 * 3_600_000],
  ] as const)('falls back to the default with a warning for %s=%j', (variable, value, key, expected) => {
    const { config, warnings } = parseConfig({ [variable]: value })
    expect(config[key]).toBe(expected)
    expect(warnings.map((warning) => warning.variable)).toEqual([variable])
  })

  it('parses the script-run limits; a retention of 0 keeps finished runs forever', () => {
    expect(parseConfig({}).config).toMatchObject({
      scriptRunConcurrency: 2,
      scriptRunConcurrencyPerUser: 2,
      scriptRunTimeoutMs: 72 * 3_600_000,
      scriptRunMaxCpus: 4,
      scriptRunMaxMemoryBytes: 8 * 1024 ** 3,
      scriptRunMaxLogBytes: 32 * 1024 ** 2,
      scriptRunMaxOutputs: 100,
      scriptRunMaxOutputBytes: 20 * 1024 ** 3,
      scriptRunRetentionDays: 30,
    })
    const { config, warnings } = parseConfig({
      SCANTOR_SCRIPT_RUN_TIMEOUT: '90s',
      SCANTOR_SCRIPT_RUN_MAX_CPUS: '0.5',
      SCANTOR_SCRIPT_RUN_MAX_MEMORY: '512MiB',
      SCANTOR_SCRIPT_RUN_RETENTION_DAYS: '0',
    })
    expect(warnings).toEqual([])
    expect(config).toMatchObject({ scriptRunTimeoutMs: 90_000, scriptRunMaxCpus: 0.5, scriptRunMaxMemoryBytes: 512 * 1024 ** 2, scriptRunRetentionDays: 0 })
  })

  it.each([
    ['SCANTOR_SCRIPT_RUN_TIMEOUT', '9000h', 'scriptRunTimeoutMs', 72 * 3_600_000],
    ['SCANTOR_SCRIPT_RUN_MAX_MEMORY', '128MiB', 'scriptRunMaxMemoryBytes', 8 * 1024 ** 3],
    ['SCANTOR_SCRIPT_RUN_MAX_LOG_BYTES', '1MiB', 'scriptRunMaxLogBytes', 32 * 1024 ** 2],
    ['SCANTOR_SCRIPT_RUN_CONCURRENCY', '0', 'scriptRunConcurrency', 2],
  ] as const)('falls back to the script-run default for %s=%j', (variable, value, key, expected) => {
    const { config, warnings } = parseConfig({ [variable]: value })
    expect(config[key]).toBe(expected)
    expect(warnings.map((warning) => warning.variable)).toEqual([variable])
  })

  it('parses the opt-out settings', () => {
    expect(parseConfig({}).config).toMatchObject({
      disclaimerUrl: null,
      optOutEnforcement: 'strict',
      optOutDnsServers: [],
      optOutAsnUrl: 'https://stat.ripe.net',
      optOutRequestRetentionDays: 90,
      optOutSubmissionLimit: 5,
    })
    const { config, warnings } = parseConfig({
      SCANTOR_OPT_OUT_ENFORCEMENT: ' bestEffort ',
      SCANTOR_OPT_OUT_DNS_SERVERS: '172.17.0.1:1053, [2001:db8::53]:53,9.9.9.9',
      SCANTOR_OPT_OUT_ASN_URL: 'http://fixtures.scantor.localhost:8089/ripestat/',
      SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS: '0',
      SCANTOR_OPT_OUT_SUBMISSION_LIMIT: '1000',
    })
    expect(warnings).toEqual([])
    expect(config).toMatchObject({
      optOutEnforcement: 'bestEffort',
      optOutDnsServers: ['172.17.0.1:1053', '[2001:db8::53]:53', '9.9.9.9'],
      optOutAsnUrl: 'http://fixtures.scantor.localhost:8089/ripestat',
      optOutRequestRetentionDays: 0,
      optOutSubmissionLimit: 1000,
    })
  })

  it.each([
    ['SCANTOR_OPT_OUT_DNS_SERVERS', 'dns.google', 'optOutDnsServers', []],
    ['SCANTOR_OPT_OUT_DNS_SERVERS', 'fe80::1%eth0', 'optOutDnsServers', []],
    ['SCANTOR_OPT_OUT_DNS_SERVERS', Array.from({ length: 9 }, (_, i) => `192.0.2.${i + 1}`).join(','), 'optOutDnsServers', []],
    ['SCANTOR_OPT_OUT_ASN_URL', 'stat.ripe.net', 'optOutAsnUrl', 'https://stat.ripe.net'],
    ['SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS', '3651', 'optOutRequestRetentionDays', 90],
    ['SCANTOR_OPT_OUT_SUBMISSION_LIMIT', '0', 'optOutSubmissionLimit', 5],
    ['SCANTOR_OPT_OUT_SUBMISSION_LIMIT', '100001', 'optOutSubmissionLimit', 5],
  ] as const)('falls back to the opt-out default for %s=%j', (variable, value, key, expected) => {
    const { config, warnings } = parseConfig({ [variable]: value })
    expect(config[key]).toEqual(expected)
    expect(warnings.map((warning) => warning.variable)).toEqual([variable])
  })

  it('keeps bundles for SCANTOR_BUNDLE_RETENTION_DAYS (1 to 3650 days)', () => {
    expect(parseConfig({}).config.bundleRetentionDays).toBe(7)
    expect(parseConfig({ SCANTOR_BUNDLE_RETENTION_DAYS: '30' }).config.bundleRetentionDays).toBe(30)
    for (const value of ['0', '3651', '1.5']) {
      const { config, warnings } = parseConfig({ SCANTOR_BUNDLE_RETENTION_DAYS: value })
      expect(config.bundleRetentionDays, value).toBe(7)
      expect(
        warnings.map((warning) => warning.variable),
        value,
      ).toEqual(['SCANTOR_BUNDLE_RETENTION_DAYS'])
    }
  })

  it('parses the live status interval (0 or at least 1s) and the node metrics retention (0 to 366 days)', () => {
    expect(parseConfig({}).config).toMatchObject({ nodeLiveStatusIntervalMs: 2000, nodeMetricsRetentionMs: 86_400_000 })
    expect(parseConfig({ SCANTOR_NODE_LIVE_STATUS_INTERVAL: '0', SCANTOR_NODE_METRICS_RETENTION: '0' }).config).toMatchObject({
      nodeLiveStatusIntervalMs: 0,
      nodeMetricsRetentionMs: 0,
    })
    expect(parseConfig({ SCANTOR_NODE_LIVE_STATUS_INTERVAL: '1s', SCANTOR_NODE_METRICS_RETENTION: '168h' }).config).toMatchObject({
      nodeLiveStatusIntervalMs: 1000,
      nodeMetricsRetentionMs: 7 * 86_400_000,
    })
    for (const [variable, value] of [
      ['SCANTOR_NODE_LIVE_STATUS_INTERVAL', '500ms'],
      ['SCANTOR_NODE_LIVE_STATUS_INTERVAL', 'fast'],
      ['SCANTOR_NODE_METRICS_RETENTION', '9000h'],
      ['SCANTOR_NODE_METRICS_RETENTION', 'forever'],
    ] as const) {
      const { config, warnings } = parseConfig({ [variable]: value })
      expect(
        warnings.map((warning) => warning.variable),
        value,
      ).toEqual([variable])
      expect(config).toMatchObject({ nodeLiveStatusIntervalMs: 2000, nodeMetricsRetentionMs: 86_400_000 })
    }
  })

  it('binds the orchestrator-created volumes to host directories only when a path is given', () => {
    expect(parseConfig({}).config).toMatchObject({ workspacesPath: null, editorHomePath: null })
    const { config } = parseConfig({ SCANTOR_WORKSPACES_DATA: ' /mnt/disk1/workspaces/ ', SCANTOR_EDITOR_HOME_DATA: 'scantor-editor-home' })
    expect(config.workspacesPath).toBe('/mnt/disk1/workspaces')
    expect(config.editorHomePath).toBeNull()
  })

  it('requires SCANTOR_ADMIN_EMAIL and SCANTOR_ADMIN_PASSWORD together', () => {
    expect(() => parseConfig({ SCANTOR_ADMIN_EMAIL: 'admin@example.com' })).toThrow(ConfigError)
    expect(() => parseConfig({ SCANTOR_ADMIN_PASSWORD: 'a-long-enough-password' })).toThrow(ConfigError)
    const { config } = parseConfig({ SCANTOR_ADMIN_EMAIL: 'Admin@Example.com', SCANTOR_ADMIN_PASSWORD: 'a-long-enough-password' })
    expect(config.adminEmail).toBe('admin@example.com')
    expect(config.adminPassword).toBe('a-long-enough-password')
  })

  it('requires SCANTOR_PASSKEY_RP_ID to be the host or a registrable suffix of it', () => {
    const publicUrl = 'https://scantor.example.com'
    expect(parseConfig({ SCANTOR_PUBLIC_URL: publicUrl, SCANTOR_PASSKEY_RP_ID: 'scantor.example.com' }).config.passkeyRpId).toBe(
      'scantor.example.com',
    )
    expect(parseConfig({ SCANTOR_PUBLIC_URL: publicUrl, SCANTOR_PASSKEY_RP_ID: 'example.com' }).config.passkeyRpId).toBe('example.com')
    expect(() => parseConfig({ SCANTOR_PUBLIC_URL: publicUrl, SCANTOR_PASSKEY_RP_ID: 'other.com' })).toThrow(ConfigError)
    expect(() => parseConfig({ SCANTOR_PUBLIC_URL: publicUrl, SCANTOR_PASSKEY_RP_ID: 'com' })).toThrow(ConfigError)
  })
})

describe('SCANTOR_TUNNEL_URL (docs/deployment.md §10.2, docs/auth.md §4.5)', () => {
  const PUBLIC = { SCANTOR_PUBLIC_URL: 'https://scantor.example.com', SCANTOR_EDITOR_URL: 'https://editor.example.com' }

  function issuesOf(env: Record<string, string>): { variable: string; message: string }[] {
    try {
      parseConfig(env)
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      return (error as ConfigError).issues
    }
    return []
  }

  it('is off when empty and keeps only the origin of an https URL', () => {
    expect(parseConfig({}).config.tunnelUrl).toBeNull()
    expect(parseConfig({ SCANTOR_TUNNEL_URL: '  ' }).config.tunnelUrl).toBeNull()
    expect(parseConfig({ ...PUBLIC, SCANTOR_TUNNEL_URL: 'https://Tunnel.Example.com/' }).config.tunnelUrl).toBe('https://tunnel.example.com')
    expect(parseConfig({ ...PUBLIC, SCANTOR_TUNNEL_URL: 'https://tunnel.example.com:443' }).config.tunnelUrl).toBe('https://tunnel.example.com')
    expect(parseConfig({ ...PUBLIC, SCANTOR_TUNNEL_URL: 'https://tunnel.example.com:8443' }).config.tunnelUrl).toBe('https://tunnel.example.com:8443')
    // The token is read only by cloudflared, never by the orchestrator.
    expect(CONFIG_VARIABLES).toContain('SCANTOR_TUNNEL_URL')
    expect(CONFIG_VARIABLES).not.toContain('SCANTOR_CLOUDFLARE_TUNNEL_TOKEN')
  })

  it.each([
    ['http://tunnel.example.com', 'must use https:'],
    ['https://tunnel.example.com/scantor', 'must not contain a path'],
    ['https://tunnel.example.com/?x=1', 'must not contain a query or fragment'],
    ['https://tunnel.example.com/#x', 'must not contain a query or fragment'],
    ['https://user:pw@tunnel.example.com', 'must not contain credentials'],
    ['tunnel.example.com', '"tunnel.example.com" is not a valid URL'],
  ])('aborts on %s, naming the reason', (value, message) => {
    expect(issuesOf({ ...PUBLIC, SCANTOR_TUNNEL_URL: value })).toEqual([{ variable: 'SCANTOR_TUNNEL_URL', message }])
  })

  it.each([
    ['localhost', 'https://localhost'],
    ['localhost with a port', 'https://localhost:8443'],
    ['an IPv4 address', 'https://127.0.0.1'],
    ['an IPv6 address', 'https://[::1]:8443'],
    ['a public IPv4 address', 'https://203.0.113.7'],
  ])('aborts on %s: requests are told apart by a DNS host', (_name, value) => {
    expect(issuesOf({ ...PUBLIC, SCANTOR_TUNNEL_URL: value })).toEqual([
      { variable: 'SCANTOR_TUNNEL_URL', message: 'must name a DNS host, not localhost or an IP address' },
    ])
  })

  it.each([
    ['the public URL', { SCANTOR_TUNNEL_URL: 'https://scantor.example.com' }, 'SCANTOR_PUBLIC_URL'],
    ['the public URL with the default port', { SCANTOR_TUNNEL_URL: 'https://scantor.example.com:443' }, 'SCANTOR_PUBLIC_URL'],
    [
      'an http public URL on the same host',
      { SCANTOR_PUBLIC_URL: 'http://scantor.example.com', SCANTOR_TUNNEL_URL: 'https://scantor.example.com' },
      'SCANTOR_PUBLIC_URL',
    ],
    [
      'the public URL on port 443',
      { SCANTOR_PUBLIC_URL: 'http://scantor.example.com:443', SCANTOR_TUNNEL_URL: 'https://scantor.example.com' },
      'SCANTOR_PUBLIC_URL',
    ],
    ['the editor URL', { SCANTOR_TUNNEL_URL: 'https://editor.example.com' }, 'SCANTOR_EDITOR_URL'],
  ])('aborts on a tunnel URL with the host of %s', (_name, env, other) => {
    expect(issuesOf({ ...PUBLIC, ...env })).toEqual([{ variable: 'SCANTOR_TUNNEL_URL', message: `must have another host than ${other}` }])
  })

  it.each([
    'https://scantor.example.com',
    'https://dash.scantor.example.com',
    'https://s3.scantor.example.com',
    'https://registry.scantor.example.com',
    'https://disclaimer.scantor.example.com',
  ])('aborts on %s, a host Traefik serves below SCANTOR_DOMAIN', (value) => {
    const env = { SCANTOR_PUBLIC_URL: 'https://dash.scantor.example.com', SCANTOR_EDITOR_URL: 'https://editor.scantor.example.com' }
    const issues = issuesOf({ ...env, SCANTOR_DOMAIN: 'scantor.example.com', SCANTOR_DASHBOARD_SUBDOMAIN: 'dash', SCANTOR_TUNNEL_URL: value })
    expect(issues.map((issue) => issue.variable)).toContain('SCANTOR_TUNNEL_URL')
    expect(issues.map((issue) => issue.message)).toContain(`must not be one of Traefik's hosts below SCANTOR_DOMAIN (${new URL(value).hostname})`)
  })

  it('aborts when the cloudflare-tunnel profile runs without a tunnel URL or a disclaimer URL', () => {
    expect(issuesOf({ COMPOSE_PROFILES: 'traefik,cloudflare-tunnel' })).toEqual([
      {
        variable: 'SCANTOR_TUNNEL_URL',
        message: 'must be set while COMPOSE_PROFILES contains cloudflare-tunnel (or set SCANTOR_DISCLAIMER_URL to tunnel only the disclaimer page)',
      },
    ])
    expect(parseConfig({ COMPOSE_PROFILES: 'traefik', SCANTOR_TUNNEL_URL: '' }).config.tunnelUrl).toBeNull()
  })

  it('lets the cloudflare-tunnel profile serve only the disclaimer page', () => {
    const env = { ...PUBLIC, COMPOSE_PROFILES: 'cloudflare-tunnel', SCANTOR_DISCLAIMER_URL: 'https://optout.example.org' }
    expect(issuesOf(env)).toEqual([])
    expect(parseConfig(env).config).toMatchObject({ tunnelUrl: null, disclaimerUrl: 'https://optout.example.org' })
  })

  it.each([
    ['another host', { ...PUBLIC, SCANTOR_TUNNEL_URL: 'https://tunnel.other.org' }],
    ['the public host on another port', { ...PUBLIC, SCANTOR_TUNNEL_URL: 'https://scantor.example.com:8443' }],
    [
      'the test stack',
      {
        SCANTOR_PUBLIC_URL: 'https://scantor.localhost',
        SCANTOR_EDITOR_URL: 'https://editor.scantor.localhost',
        SCANTOR_DOMAIN: 'scantor.localhost',
        SCANTOR_TUNNEL_URL: 'https://tunnel.scantor.localhost:8443',
      },
    ],
    [
      'a subdomain below SCANTOR_DOMAIN that Traefik does not serve',
      { SCANTOR_PUBLIC_URL: 'https://scantor.example.com', SCANTOR_DOMAIN: 'scantor.example.com', SCANTOR_TUNNEL_URL: 'https://tunnel.scantor.example.com' },
    ],
    ['the profile', { ...PUBLIC, COMPOSE_PROFILES: 'cloudflare-tunnel', SCANTOR_TUNNEL_URL: 'https://tunnel.example.com' }],
  ])('accepts %s', (_name, env) => {
    expect(issuesOf(env)).toEqual([])
    expect(parseConfig(env).config.tunnelUrl).toBe(env.SCANTOR_TUNNEL_URL)
  })

  it('checks SCANTOR_PASSKEY_RP_ID against the public host only; the tunnel falls back to its own host', () => {
    const { config } = parseConfig({ ...PUBLIC, SCANTOR_PASSKEY_RP_ID: 'example.com', SCANTOR_TUNNEL_URL: 'https://tunnel.other.org' })
    expect(config.passkeyRpId).toBe('example.com')
    expect(issuesOf({ ...PUBLIC, SCANTOR_PASSKEY_RP_ID: 'other.org', SCANTOR_TUNNEL_URL: 'https://tunnel.other.org' }).map((issue) => issue.variable)).toEqual([
      'SCANTOR_PASSKEY_RP_ID',
    ])
  })
})

describe('SCANTOR_DISCLAIMER_URL (docs/deployment.md §10.3)', () => {
  const variable = 'SCANTOR_DISCLAIMER_URL'
  const PUBLIC = {
    SCANTOR_PUBLIC_URL: 'https://scantor.example.com',
    SCANTOR_EDITOR_URL: 'https://editor.example.com',
    SCANTOR_S3_PUBLIC_URL: 'https://s3.example.com',
    SCANTOR_AMQP_PUBLIC_URL: 'amqps://AMQP.example.com:443',
    SCANTOR_REGISTRY_PUBLIC_HOST: 'registry.example.com:5000',
  }
  const clash = (name: string) => ({ variable, message: `must have another host name than ${name} (in development use http://disclaimer.localhost:3002)` })

  function issuesOf(env: Record<string, string>): { variable: string; message: string }[] {
    try {
      parseConfig(env)
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      return (error as ConfigError).issues
    }
    return []
  }

  it('is off when empty and keeps the origin of the URL', () => {
    expect(parseConfig({ SCANTOR_DISCLAIMER_URL: ' ' }).config.disclaimerUrl).toBeNull()
    expect(parseConfig({ ...PUBLIC, SCANTOR_DISCLAIMER_URL: 'https://Disclaimer.Example.com/' }).config.disclaimerUrl).toBe('https://disclaimer.example.com')
    expect(CONFIG_VARIABLES).toContain('SCANTOR_DISCLAIMER_URL')
    // The port of the ports overlay is read by compose only.
    expect(CONFIG_VARIABLES).not.toContain('SCANTOR_DISCLAIMER_PORT')
  })

  it('accepts its own host name in development and in the test stack', () => {
    expect(issuesOf({ SCANTOR_DISCLAIMER_URL: 'http://disclaimer.localhost:3002' })).toEqual([])
    const stack = {
      COMPOSE_PROFILES: 'traefik',
      SCANTOR_DOMAIN: 'scantor.localhost',
      SCANTOR_PUBLIC_URL: 'https://scantor.localhost',
      SCANTOR_EDITOR_URL: 'https://editor.scantor.localhost',
      SCANTOR_S3_PUBLIC_URL: 'https://s3.scantor.localhost',
      SCANTOR_AMQP_PUBLIC_URL: 'amqps://amqp.scantor.localhost:443',
      SCANTOR_REGISTRY_PUBLIC_HOST: 'registry.scantor.localhost',
      SCANTOR_TUNNEL_URL: 'https://tunnel.scantor.localhost:8443',
      SCANTOR_DISCLAIMER_URL: 'https://disclaimer.scantor.localhost',
    }
    expect(issuesOf(stack)).toEqual([])
  })

  it('refuses http outside localhost and *.localhost', () => {
    expect(issuesOf({ ...PUBLIC, SCANTOR_DISCLAIMER_URL: 'http://disclaimer.example.com' })).toEqual([
      { variable, message: 'must use https (http only for localhost and *.localhost)' },
    ])
    expect(issuesOf({ ...PUBLIC, SCANTOR_DISCLAIMER_URL: 'http://127.0.0.2:3002' })).toEqual([])
  })

  it('refuses http://localhost:3002 next to the development defaults, whose services live on localhost', () => {
    expect(issuesOf({ SCANTOR_DISCLAIMER_URL: 'http://localhost:3002' })).toEqual([
      clash('SCANTOR_PUBLIC_URL'),
      clash('SCANTOR_EDITOR_URL'),
      clash('SCANTOR_S3_PUBLIC_URL'),
      clash('SCANTOR_AMQP_PUBLIC_URL'),
      clash('SCANTOR_REGISTRY_PUBLIC_HOST'),
    ])
  })

  it.each([
    ['SCANTOR_PUBLIC_URL', 'https://scantor.example.com:8443', {}],
    ['SCANTOR_EDITOR_URL', 'https://editor.example.com', {}],
    ['SCANTOR_TUNNEL_URL', 'https://tunnel.example.com', { SCANTOR_TUNNEL_URL: 'https://tunnel.example.com:8443' }],
    ['SCANTOR_S3_PUBLIC_URL', 'https://s3.example.com:9443', {}],
    ['SCANTOR_AMQP_PUBLIC_URL', 'https://amqp.example.com', {}],
    ['SCANTOR_REGISTRY_PUBLIC_HOST', 'https://registry.example.com', {}],
  ])('refuses the host name of %s, whatever the port', (name, value, extra) => {
    expect(issuesOf({ ...PUBLIC, ...extra, SCANTOR_DISCLAIMER_URL: value })).toEqual([clash(name)])
  })

  it('compares host names as the listener and the 421 rule do: an absolute name (trailing dot) is the same host', () => {
    expect(issuesOf({ ...PUBLIC, SCANTOR_DISCLAIMER_URL: 'https://scantor.example.com.' })).toEqual([clash('SCANTOR_PUBLIC_URL')])
    expect(issuesOf({ ...PUBLIC, SCANTOR_PUBLIC_URL: 'https://scantor.example.com.', SCANTOR_DISCLAIMER_URL: 'https://scantor.example.com' })).toEqual([
      clash('SCANTOR_PUBLIC_URL'),
    ])
    expect(issuesOf({ ...PUBLIC, SCANTOR_DISCLAIMER_URL: 'https://Editor.Example.com.:8443' })).toEqual([clash('SCANTOR_EDITOR_URL')])
    expect(issuesOf({ ...PUBLIC, SCANTOR_DISCLAIMER_URL: 'https://disclaimer.example.com.' })).toEqual([])
    const traefik = {
      SCANTOR_DOMAIN: 'scantor.example.com',
      SCANTOR_PUBLIC_URL: 'https://scantor.example.com',
      SCANTOR_EDITOR_URL: 'https://editor.scantor.example.com',
    }
    expect(issuesOf({ ...traefik, SCANTOR_DISCLAIMER_URL: 'https://s3.scantor.example.com.' })).toEqual([
      { variable, message: "must not be another of Traefik's hosts below SCANTOR_DOMAIN (use disclaimer.<domain>)" },
    ])
  })

  it('takes disclaimer.<domain> below SCANTOR_DOMAIN and no other host of Traefik', () => {
    const traefik = {
      SCANTOR_DOMAIN: 'scantor.example.com',
      SCANTOR_DASHBOARD_SUBDOMAIN: 'dash',
      SCANTOR_PUBLIC_URL: 'https://dash.scantor.example.com',
      SCANTOR_EDITOR_URL: 'https://editor.scantor.example.com',
    }
    const traefikHost = { variable, message: "must not be another of Traefik's hosts below SCANTOR_DOMAIN (use disclaimer.<domain>)" }
    expect(issuesOf({ ...traefik, SCANTOR_DISCLAIMER_URL: 'https://disclaimer.scantor.example.com' })).toEqual([])
    expect(issuesOf({ ...traefik, SCANTOR_DISCLAIMER_URL: 'https://optout.scantor.example.com' })).toEqual([])
    expect(issuesOf({ ...traefik, SCANTOR_DISCLAIMER_URL: 'https://scantor.example.com' })).toEqual([traefikHost])
    expect(issuesOf({ ...traefik, SCANTOR_DISCLAIMER_URL: 'https://mongo-express.scantor.example.com' })).toEqual([traefikHost])
    expect(issuesOf({ ...traefik, SCANTOR_DISCLAIMER_URL: 'https://dash.scantor.example.com' })).toEqual([clash('SCANTOR_PUBLIC_URL'), traefikHost])
  })
})

describe('analyticsUserEnabled', () => {
  // docs/deployment.md §4.3: the read-only analytics user exists while the MongoDB TCP router or a read-only
  // mongo-express connects with it; mongo-express is read-only by default.
  it('is on by default, for the read-only mongo-express', () => {
    const { config } = parseConfig({})
    expect(config.mongoExpressReadonly).toBe(true)
    expect(config.exposeMongo).toBe(false)
    expect(analyticsUserEnabled(config)).toBe(true)
  })

  it.each([
    [false, false, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
  ])('exposeMongo=%s, mongoExpressReadonly=%s → %s', (exposeMongo, mongoExpressReadonly, expected) => {
    const { config } = parseConfig({ SCANTOR_EXPOSE_MONGO: String(exposeMongo), SCANTOR_MONGO_EXPRESS_READONLY: String(mongoExpressReadonly) })
    expect(analyticsUserEnabled(config)).toBe(expected)
  })
})
