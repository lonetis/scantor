import { parseDocument } from 'yaml'
import { COMPOSE_FILES, loadComposeLint, RepoCopy } from '../helpers/authz-lint'
import { expect, test } from '../fixtures'

// Thin wrapper over the rule function of tests/scripts/lint-compose.mjs (docs/testing.md §11, §14 decision 12): the
// compose files of the checkout pass, and each rule fails on a throwaway copy of the compose files in which exactly
// that rule is broken. `just lint-compose` runs the same function.

const PROD = 'docker-compose.prod.yml'
const DEV = 'docker-compose.dev.yml'
const PORTS = 'docker-compose.ports.yml'
const STACK = 'tests/docker/stack.tests.yml'
const TESTS = 'docker-compose.tests.yml'

/** The infrastructure services that must be identical in the dev and prod compose files. */
const INFRASTRUCTURE = ['data-init', 'mongo', 'rabbitmq', 'rustfs', 'registry', 'mongo-express', 'traefik', 'cloudflared'] as const

/** Edits one service of a compose file through the YAML document model (anchors and formatting are kept). */
async function editService(copy: RepoCopy, file: string, service: string, edit: (path: (string | number)[], doc: ReturnType<typeof parseDocument>) => void) {
  const doc = parseDocument(await copy.read(file))
  edit(['services', service], doc)
  await copy.write(file, doc.toString())
}

interface RuleCase {
  title: string
  /** breaks the rule in the throwaway copy */
  breakRule(copy: RepoCopy): Promise<void>
  /** the problem lint-compose must report */
  problem: string | RegExp
  /** the feature the rule belongs to (default OPS-002) */
  tag?: string
}

/** The problem of an orchestrator whose default route may leave through another network than `scantor`. */
const ROUTE_PROBLEM = (file: string) =>
  `${file}: the orchestrator's scantor network needs a gw_priority of at least 1, above its other networks (its default route never uses scantor-sandbox)`

const RULES: RuleCase[] = [
  {
    title: 'Traefik exposes containers by default',
    breakRule: (copy) => copy.replace(PROD, '--providers.docker.exposedbydefault=false', '--providers.docker.exposedbydefault=true'),
    problem: `${PROD}: traefik lacks --providers.docker.exposedbydefault=false`,
  },
  {
    title: 'Traefik lacks the compose-project constraint',
    breakRule: (copy) => copy.replace(PROD, /\n\s+- --providers\.docker\.constraints=[^\n]+/, ''),
    problem: `${PROD}: traefik lacks --providers.docker.constraints=Label(\`com.docker.compose.project\`,\`scantor\`)`,
  },
  {
    title: 'Traefik serves its API insecurely',
    breakRule: (copy) => copy.replace(PROD, '--api.insecure=false', '--api.insecure=true'),
    problem: `${PROD}: traefik lacks --api.insecure=false`,
  },
  {
    title: 'cloudflared joins another network than scantor-tunnel',
    breakRule: (copy) => editService(copy, PROD, 'cloudflared', (path, doc) => doc.addIn([...path, 'networks'], 'scantor')),
    problem: `${PROD}: cloudflared must join only the scantor-tunnel network`,
  },
  {
    title: 'another service than the orchestrator joins scantor-tunnel',
    breakRule: (copy) => editService(copy, PROD, 'mongo-express', (path, doc) => doc.addIn([...path, 'networks'], 'scantor-tunnel')),
    problem: `${PROD}: mongo-express must not join scantor-tunnel (only the orchestrator and cloudflared)`,
  },
  {
    title: 'a test stack service besides the stand-in tunnel joins scantor-tunnel',
    breakRule: (copy) => editService(copy, STACK, 'fixtures', (path, doc) => doc.setIn([...path, 'networks'], doc.createNode(['scantor', 'scantor-tunnel']))),
    problem: `${STACK}: fixtures must not join scantor-tunnel (only the orchestrator and tunnel)`,
  },
  {
    title: 'the network scantor-tunnel is internal',
    breakRule: (copy) =>
      copy.replace(PROD, '  scantor-tunnel:\n    name: scantor-tunnel\n', '  scantor-tunnel:\n    name: scantor-tunnel\n    internal: true\n'),
    problem: `${PROD}: the network scantor-tunnel must be a plain bridge named scantor-tunnel (not internal)`,
  },
  {
    title: 'the orchestrator leaves scantor-tunnel',
    breakRule: (copy) => editService(copy, PROD, 'orchestrator', (path, doc) => doc.deleteIn([...path, 'networks', 'scantor-tunnel'])),
    problem: `${PROD}: the orchestrator must join scantor-tunnel`,
  },
  {
    title: 'the orchestrator’s scantor network has no gw_priority',
    breakRule: (copy) => editService(copy, PROD, 'orchestrator', (path, doc) => doc.deleteIn([...path, 'networks', 'scantor', 'gw_priority'])),
    problem: ROUTE_PROBLEM(PROD),
    tag: '@OPS-010',
  },
  {
    title: 'scantor-sandbox gets the gw_priority of scantor in the dev file',
    breakRule: (copy) =>
      editService(copy, DEV, 'orchestrator', (path, doc) => doc.setIn([...path, 'networks', 'scantor-sandbox'], doc.createNode({ gw_priority: 1 }))),
    problem: ROUTE_PROBLEM(DEV),
    tag: '@OPS-010',
  },
  {
    title: 'the orchestrator’s networks are a list again',
    breakRule: (copy) =>
      editService(copy, PROD, 'orchestrator', (path, doc) =>
        doc.setIn([...path, 'networks'], doc.createNode(['scantor', 'scantor-sandbox', 'scantor-scripts', 'scantor-tunnel'])),
      ),
    problem: ROUTE_PROBLEM(PROD),
    tag: '@OPS-010',
  },
  {
    title: 'the disclaimer router targets the dashboard port',
    breakRule: (copy) =>
      copy.replace(
        PROD,
        'traefik.http.services.scantor-disclaimer.loadbalancer.server.port=3002',
        'traefik.http.services.scantor-disclaimer.loadbalancer.server.port=3000',
      ),
    problem: `${PROD}: the orchestrator needs the label traefik.http.services.scantor-disclaimer.loadbalancer.server.port=3002`,
    tag: '@OPS-010',
  },
  {
    title: 'the ports overlay does not publish the disclaimer listener',
    breakRule: (copy) =>
      copy.replace(PORTS, '"${SCANTOR_BIND_ADDRESS}:${SCANTOR_DISCLAIMER_PORT}:3002"', '"${SCANTOR_BIND_ADDRESS}:${SCANTOR_DISCLAIMER_PORT}:3000"'),
    problem: `${PORTS}: the orchestrator must publish the disclaimer listener as "\${SCANTOR_BIND_ADDRESS}:\${SCANTOR_DISCLAIMER_PORT}:3002"`,
    tag: '@OPS-010',
  },
  {
    title: 'the dev file has no disclaimer router',
    breakRule: (copy) => copy.replace(DEV, /\n\s+- traefik\.http\.routers\.scantor-disclaimer\.rule=[^\n]+/, ''),
    problem: `${DEV}: the orchestrator needs the label traefik.http.routers.scantor-disclaimer.rule=Host(\`disclaimer.\${SCANTOR_DOMAIN}\`)`,
    tag: '@OPS-010',
  },
  {
    title: 'cloudflared starts without the cloudflare-tunnel profile',
    breakRule: (copy) => editService(copy, PROD, 'cloudflared', (path, doc) => doc.deleteIn([...path, 'profiles'])),
    problem: `${PROD}: cloudflared must have exactly the profile cloudflare-tunnel`,
  },
  {
    title: 'cloudflared serves its metrics beyond its loopback',
    breakRule: (copy) => copy.replace(PROD, '"--metrics", "127.0.0.1:20241", "run"', '"--metrics", "0.0.0.0:20241", "run"'),
    problem: `${PROD}: cloudflared must run with --metrics 127.0.0.1:20241`,
  },
  {
    title: 'the cloudflared healthcheck asks another metrics address',
    breakRule: (copy) => copy.replace(PROD, '"--metrics", "127.0.0.1:20241", "ready"', '"--metrics", "0.0.0.0:20241", "ready"'),
    problem: `${PROD}: the cloudflared healthcheck must use --metrics 127.0.0.1:20241`,
  },
  {
    title: 'cloudflared gets its token on the command line',
    breakRule: (copy) => copy.replace(PROD, '"127.0.0.1:20241", "run"]', '"127.0.0.1:20241", "run", "--token", "${SCANTOR_CLOUDFLARE_TUNNEL_TOKEN}"]'),
    problem: `${PROD}: cloudflared must not get its token on the command line`,
  },
  {
    title: 'cloudflared gets more environment than its token',
    breakRule: (copy) => editService(copy, PROD, 'cloudflared', (path, doc) => doc.addIn([...path, 'environment'], 'TUNNEL_METRICS=0.0.0.0:20241')),
    problem: `${PROD}: cloudflared must get exactly TUNNEL_TOKEN=\${SCANTOR_CLOUDFLARE_TUNNEL_TOKEN} as its environment`,
  },
  {
    title: 'cloudflared reads the .env file',
    breakRule: (copy) => editService(copy, PROD, 'cloudflared', (path, doc) => doc.setIn([...path, 'env_file'], doc.createNode(['.env']))),
    problem: `${PROD}: cloudflared must have no env_file`,
  },
  {
    title: 'the ports overlay publishes a cloudflared port',
    breakRule: (copy) => editService(copy, PORTS, 'cloudflared', (path, doc) => doc.setIn([...path, 'ports'], doc.createNode(['127.0.0.1:20241:20241']))),
    problem: `${PORTS}: cloudflared must publish no ports`,
  },
  {
    title: 'the production file has no cloudflared service',
    breakRule: (copy) => editService(copy, PROD, 'cloudflared', (path, doc) => doc.deleteIn(path)),
    problem: `${PROD}: no cloudflared service`,
  },
  {
    title: 'the RabbitMQ management GUI is published on the public bind address',
    breakRule: (copy) =>
      copy.replace(
        PORTS,
        '"${SCANTOR_ADMIN_BIND_ADDRESS}:${SCANTOR_RABBITMQ_MANAGEMENT_PORT}:15672"',
        '"${SCANTOR_BIND_ADDRESS}:${SCANTOR_RABBITMQ_MANAGEMENT_PORT}:15672"',
      ),
    problem: /^docker-compose\.ports\.yml: rabbitmq publishes 15672 without \$\{SCANTOR_ADMIN_BIND_ADDRESS\}/,
  },
  {
    title: 'MongoDB is published on the public bind address',
    breakRule: (copy) => copy.replace(PORTS, '"${SCANTOR_ADMIN_BIND_ADDRESS}:${SCANTOR_MONGO_PORT}:27017"', '"0.0.0.0:${SCANTOR_MONGO_PORT}:27017"'),
    problem: /^docker-compose\.ports\.yml: mongo publishes 27017 without \$\{SCANTOR_ADMIN_BIND_ADDRESS\}/,
  },
  {
    title: 'mongo-express is published on the public bind address',
    breakRule: (copy) =>
      copy.replace(PORTS, '"${SCANTOR_ADMIN_BIND_ADDRESS}:${SCANTOR_MONGO_EXPRESS_PORT}:8081"', '"${SCANTOR_BIND_ADDRESS}:${SCANTOR_MONGO_EXPRESS_PORT}:8081"'),
    problem: /^docker-compose\.ports\.yml: mongo-express publishes 8081 without \$\{SCANTOR_ADMIN_BIND_ADDRESS\}/,
  },
  {
    title: 'the RustFS console is published on the public bind address',
    breakRule: (copy) =>
      copy.replace(
        PORTS,
        '"${SCANTOR_ADMIN_BIND_ADDRESS}:${SCANTOR_RUSTFS_CONSOLE_PORT}:9001"',
        '"${SCANTOR_BIND_ADDRESS}:${SCANTOR_RUSTFS_CONSOLE_PORT}:9001"',
      ),
    problem: /^docker-compose\.ports\.yml: rustfs publishes 9001 without \$\{SCANTOR_ADMIN_BIND_ADDRESS\}/,
  },
  {
    title: 'the production file publishes a direct port again',
    breakRule: (copy) => editService(copy, PROD, 'mongo', (path, doc) => doc.setIn([...path, 'ports'], doc.createNode(['127.0.0.1:27017:27017']))),
    problem: `${PROD}: mongo publishes ports; direct ports belong in ${PORTS}`,
  },
  {
    title: 'the ports overlay changes more than ports',
    breakRule: (copy) => editService(copy, PORTS, 'rabbitmq', (path, doc) => doc.setIn([...path, 'user'], 'root')),
    problem: `${PORTS}: rabbitmq may set only ports, not user`,
  },
  {
    title: 'the MongoDB TCP router is enabled without SCANTOR_EXPOSE_MONGO',
    breakRule: (copy) => copy.replace(PROD, 'traefik.enable=${SCANTOR_EXPOSE_MONGO}', 'traefik.enable=true'),
    problem: `${PROD}: the MongoDB TCP router must be enabled only by traefik.enable=\${SCANTOR_EXPOSE_MONGO}`,
  },
  {
    title: 'mongo-express is writable',
    breakRule: (copy) => copy.replace(PROD, 'ME_CONFIG_OPTIONS_READONLY=${SCANTOR_MONGO_EXPRESS_READONLY}', 'ME_CONFIG_OPTIONS_READONLY=false'),
    problem: `${PROD}: mongo-express must set ME_CONFIG_OPTIONS_READONLY=\${SCANTOR_MONGO_EXPRESS_READONLY}`,
  },
  {
    title: 'mongod runs without --noscripting',
    breakRule: (copy) => copy.replace(PROD, '"--noscripting", ', ''),
    problem: `${PROD}: mongod must run with --noscripting`,
  },
  {
    title: 'mongod logs slow operations',
    breakRule: (copy) => copy.replace(PROD, '"--slowOpSampleRate", "0", ', ''),
    problem: `${PROD}: mongod must run with --slowOpSampleRate 0`,
  },
  {
    title: 'RabbitMQ enables its Prometheus plugin',
    breakRule: (copy) => copy.replace(PROD, 'RABBITMQ_ENABLED_PLUGINS=rabbitmq_management\n', 'RABBITMQ_ENABLED_PLUGINS=rabbitmq_management,rabbitmq_prometheus\n'),
    problem: `${PROD}: rabbitmq must enable only the management plugin (RABBITMQ_ENABLED_PLUGINS=rabbitmq_management)`,
  },
  ...(['orchestrator', 'mongo', 'rabbitmq'] as const).map<RuleCase>((service) => ({
    title: `the ${service} service has no memory limit`,
    breakRule: (copy) => editService(copy, PROD, service, (path, doc) => doc.deleteIn([...path, 'mem_limit'])),
    problem: `${PROD}: ${service} has no mem_limit`,
  })),
  {
    title: 'the orchestrator mounts scantor-workspaces',
    breakRule: (copy) => editService(copy, PROD, 'orchestrator', (path, doc) => doc.addIn([...path, 'volumes'], 'scantor-workspaces:/workspaces')),
    problem: `${PROD}: the orchestrator must never mount scantor-workspaces`,
  },
  ...(['orchestrator', 'traefik'] as const).map<RuleCase>((service) => ({
    title: `the ${service} service has no env_file .env`,
    breakRule: (copy) => editService(copy, PROD, service, (path, doc) => doc.deleteIn([...path, 'env_file'])),
    problem: `${PROD}: ${service} must have env_file .env`,
  })),
  {
    title: 'the registry mounts its data from a fixed volume',
    breakRule: (copy) => copy.replace(PROD, '${SCANTOR_REGISTRY_DATA}:/var/lib/registry', 'scantor-registry-data:/var/lib/registry'),
    problem: `${PROD}: registry must mount /var/lib/registry from \${SCANTOR_REGISTRY_DATA}`,
  },
  {
    title: 'a production service has no healthcheck',
    breakRule: (copy) => editService(copy, PROD, 'node', (path, doc) => doc.deleteIn([...path, 'healthcheck'])),
    problem: `${PROD}: node has no healthcheck`,
  },
  {
    title: 'mongo runs as root again',
    breakRule: (copy) => editService(copy, PROD, 'mongo', (path, doc) => doc.deleteIn([...path, 'user'])),
    problem: `${PROD}: mongo must run as user mongodb`,
  },
  {
    title: 'rabbitmq starts before data-init has prepared its data',
    breakRule: (copy) => editService(copy, PROD, 'rabbitmq', (path, doc) => doc.setIn([...path, 'depends_on', 'data-init', 'condition'], 'service_started')),
    problem: `${PROD}: rabbitmq must depend on data-init with condition service_completed_successfully`,
  },
  {
    title: 'data-init does not prepare the RustFS data location',
    breakRule: (copy) => copy.replace(PROD, '${SCANTOR_RUSTFS_DATA}:/data/rustfs', 'scantor-rustfs-data:/data/rustfs'),
    problem: `${PROD}: data-init must mount /data/rustfs from \${SCANTOR_RUSTFS_DATA}`,
  },
  {
    title: 'the one-shot data-init restarts, so it needs a healthcheck',
    breakRule: (copy) => editService(copy, PROD, 'data-init', (path, doc) => doc.setIn([...path, 'restart'], 'on-failure')),
    problem: `${PROD}: data-init has no healthcheck`,
  },
  {
    title: 'the test runner disables its healthcheck',
    breakRule: (copy) => editService(copy, TESTS, 'test-runner', (path, doc) => doc.setIn([...path, 'healthcheck'], doc.createNode({ disable: true }))),
    problem: `${TESTS}: test-runner has no healthcheck`,
  },
  {
    title: 'a production compose variable has a default',
    breakRule: (copy) => copy.replace(PROD, 'mem_limit: ${SCANTOR_ORCHESTRATOR_MEMORY_LIMIT}', 'mem_limit: ${SCANTOR_ORCHESTRATOR_MEMORY_LIMIT:-2g}'),
    problem: /^docker-compose\.prod\.yml:\d+: no defaults in compose files \(\$\{SCANTOR_ORCHESTRATOR_MEMORY_LIMIT:-2g\}\)$/,
  },
  {
    title: 'a variable of the test stack override has a default',
    breakRule: (copy) => copy.replace(STACK, 'scantor-test-fixtures:${SCANTOR_IMAGE_TAG}', 'scantor-test-fixtures:${SCANTOR_IMAGE_TAG-dev}'),
    problem: /^tests\/docker\/stack\.tests\.yml:\d+: no defaults in compose files \(\$\{SCANTOR_IMAGE_TAG-dev\}\)$/,
  },
]

test.describe('lint-compose', () => {
  // No session is needed: without this the worker's tenant would be created (and signed in) for nothing.
  test.use({ storageState: { cookies: [], origins: [] } })

  test('the compose files of the checkout pass every rule', { tag: ['@OPS-001', '@OPS-002', '@OPS-010'] }, async ({ env }) => {
    const { lintCompose, INFRASTRUCTURE_SERVICES } = await loadComposeLint()
    expect(INFRASTRUCTURE_SERVICES).toEqual([...INFRASTRUCTURE])
    expect(lintCompose(env.paths.repo)).toEqual([])
  })

  test('only the image prefix fallback is allowed as a default', { tag: ['@OPS-002'] }, async ({ env }) => {
    const { lintCompose } = await loadComposeLint()
    const prod = await RepoCopy.create(COMPOSE_FILES)
    try {
      expect(await prod.read(PROD), 'the production file uses the allowed fallback').toContain('${SCANTOR_IMAGE_PREFIX-ghcr.io/lonetis/}')
      await prod.replace(PROD, '${SCANTOR_IMAGE_PREFIX-ghcr.io/lonetis/}scantor-orchestrator', '${SCANTOR_IMAGE_PREFIX-docker.io/lonetis/}scantor-orchestrator')
      expect(lintCompose(prod.root)).toEqual([
        expect.stringMatching(/^docker-compose\.prod\.yml:\d+: no defaults in compose files \(\$\{SCANTOR_IMAGE_PREFIX-docker\.io\/lonetis\/\}\)$/),
      ])
    } finally {
      await prod.dispose()
    }
    expect(lintCompose(env.paths.repo)).toEqual([])
  })

  for (const service of INFRASTRUCTURE) {
    test(`a difference in the ${service} service between dev and prod fails`, { tag: ['@OPS-001'] }, async () => {
      const { lintCompose } = await loadComposeLint()
      const copy = await RepoCopy.create(COMPOSE_FILES)
      try {
        await editService(copy, DEV, service, (path, doc) => doc.setIn([...path, 'container_name'], `${service}-drifted`))
        expect(lintCompose(copy.root)).toEqual([`the ${service} service differs between docker-compose.dev.yml and docker-compose.prod.yml`])
      } finally {
        await copy.dispose()
      }
    })
  }

  for (const rule of RULES) {
    test(`fails when ${rule.title}`, { tag: [rule.tag ?? '@OPS-002'] }, async () => {
      const { lintCompose } = await loadComposeLint()
      const copy = await RepoCopy.create(COMPOSE_FILES)
      try {
        await rule.breakRule(copy)
        const problems = lintCompose(copy.root)
        expect(problems).toContainEqual(typeof rule.problem === 'string' ? rule.problem : expect.stringMatching(rule.problem))
      } finally {
        await copy.dispose()
      }
    })
  }
})
