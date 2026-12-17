# Deployment

This document specifies how scantor runs. It covers the compose services of the master: images, commands,
healthchecks, networks, volumes, ports and environment. It covers the three compose files (development
with hot reload, production from GHCR images, and the dockerized test runner), Traefik as the optional
TLS front door, the optional Cloudflare Tunnel as a second origin, secret handling (HKDF derivation,
`just init`, the startup guard), resource guards, production setup and updates, remote node deployment,
backups, observability, and maintenance recipes.
The YAML drafts below are near-final; implementers refine them but keep their names, ports, networks,
volumes and variables. Variables are only *named* here and documented with their defaults in
`.env.example`. The node daemon is specified in [nodes](nodes.md), the editor and workspace helpers in
[editor](editor.md), and the system context in [architecture](architecture.md).

## 1. Topology

```
                         Internet / LAN
                               │
      SCANTOR_TRAEFIK_BIND_ADDRESS :80/:443 (profile traefik)   SCANTOR_BIND_ADDRESS     SCANTOR_ADMIN_BIND_ADDRESS
                               │                                (public services)        (admin GUIs, databases)
┌──────────────────────────────┼───────────── network: scantor ───────────────────────────────────────────┐
│ traefik ──► orchestrator :3000 (dashboard, API, MCP)  :3001 (editor origin)   ◄── :SCANTOR_PORT / :SCANTOR_EDITOR_PORT
│             orchestrator :3002 (disclaimer page)                              ◄── :SCANTOR_DISCLAIMER_PORT
│         ──► registry :5000                                                    ◄── :SCANTOR_REGISTRY_PORT (host daemon pushes/pulls via localhost)
│         ──► rustfs :9000 (S3)  :9001 (console)                                ◄── :SCANTOR_S3_PORT / admin :SCANTOR_RUSTFS_CONSOLE_PORT
│         ──► rabbitmq :15672 (mgmt)  TCP :5672 (AMQP)                          ◄── admin :SCANTOR_RABBITMQ_MANAGEMENT_PORT / :SCANTOR_AMQP_PORT
│         ──► mongo-express :8081                                               ◄── admin :SCANTOR_MONGO_EXPRESS_PORT
│         ──► mongo TCP :27017 (only SCANTOR_EXPOSE_MONGO=true)                 ◄── admin :SCANTOR_MONGO_PORT
│ node (built-in daemon, Docker socket)    orchestrator attachment: gw_priority 1 (its default route)      │
└───────┬───────────────────────┬──────────┬─────────────────────────────────────────────────────────────┘
        │ orchestrator          │ rabbitmq │ rustfs           (also attached)
┌───────▼───────────────────────▼──────────▼──── network: scantor-sandbox ────────────────────────────────┐
│ master workers scantor-w-* (built-in node)      editors scantor-editor-* (orchestrator)                 │
│ bridge in the built-in node's opt-out table (inet scantor_optout); so is scantor-egress's                │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────┘
 network: scantor-egress (created by the orchestrator at boot): git helpers scantor-h-*, test runs scantor-t-*
 network: scantor-scripts (compose, internal: true): orchestrator, rustfs, script runs scantor-s-*
 network: scantor-tunnel (compose): orchestrator and cloudflared (profile cloudflare-tunnel; outbound to Cloudflare
   on port 7844, no host port) ──► orchestrator :3000 (tunnel URL) and :3002 (disclaimer host, a second route)
 host network: node resolver scantor-dns-* of the built-in node, bound only to the scantor-sandbox gateway :53;
   netpol helper scantor-netpol-* (one-shot: egress deny chain and opt-out table); metrics helper scantor-metrics-*
   of the built-in node (no port: it reads the host's interface counters for the node metrics)
 host Docker daemon: builds (BuildKit), helpers, editors, test runs, script runs, master workers, node resolver,
   metrics helper
```

Host ports and the address variable they bind to. Only Traefik's and the registry's are in
`docker-compose.prod.yml`; the others come from the overlay `docker-compose.ports.yml` (§6.4), which
`COMPOSE_FILE` in `.env` includes by default and a deployment behind Traefik leaves out:

| Service | Container port | Host port variable | Bind address variable | Purpose |
|---|---|---|---|---|
| orchestrator | 3000 | `SCANTOR_PORT` | `SCANTOR_BIND_ADDRESS` | dashboard, `/api`, `/mcp` |
| orchestrator | 3001 | `SCANTOR_EDITOR_PORT` | `SCANTOR_BIND_ADDRESS` | editor origin ([editor](editor.md)) |
| orchestrator | 3002 | `SCANTOR_DISCLAIMER_PORT` | `SCANTOR_BIND_ADDRESS` | disclaimer page (§10.3); the listener runs only while `SCANTOR_DISCLAIMER_URL` is set |
| rabbitmq | 5672 | `SCANTOR_AMQP_PORT` | `SCANTOR_BIND_ADDRESS` | AMQP for remote workers without Traefik |
| rustfs | 9000 | `SCANTOR_S3_PORT` | `SCANTOR_BIND_ADDRESS` | S3 (presigned URLs) |
| registry | 5000 | `SCANTOR_REGISTRY_PORT` | `SCANTOR_BIND_ADDRESS` | registry; **the master's host daemon uses `localhost:${SCANTOR_REGISTRY_PORT}`** |
| rabbitmq | 15672 | `SCANTOR_RABBITMQ_MANAGEMENT_PORT` | `SCANTOR_ADMIN_BIND_ADDRESS` | management UI |
| rustfs | 9001 | `SCANTOR_RUSTFS_CONSOLE_PORT` | `SCANTOR_ADMIN_BIND_ADDRESS` | RustFS console (`/rustfs/console/`) |
| mongo-express | 8081 | `SCANTOR_MONGO_EXPRESS_PORT` | `SCANTOR_ADMIN_BIND_ADDRESS` | DB browser |
| mongo | 27017 | `SCANTOR_MONGO_PORT` | `SCANTOR_ADMIN_BIND_ADDRESS` | direct DB access (needs `directConnection=true`) |
| traefik | 80, 443 | `SCANTOR_HTTP_PORT`, `SCANTOR_HTTPS_PORT` | `SCANTOR_TRAEFIK_BIND_ADDRESS` | public entry (profile `traefik`) |

cloudflared (profile `cloudflare-tunnel`, §4.10) publishes no port: it connects outbound to Cloudflare and
forwards the requests of the tunnel URL to `orchestrator:3000` and those of the disclaimer host to
`orchestrator:3002`, the only service on its network `scantor-tunnel` (§10.2, §10.3).

`SCANTOR_BIND_ADDRESS` must include loopback: use `127.0.0.1`, `0.0.0.0` or `::`. The master's
host Docker daemon pushes to and pulls from the registry at `localhost:${SCANTOR_REGISTRY_PORT}`, so
binding only a specific non-loopback address breaks builds. Without Traefik, admin GUIs are reached
through an SSH tunnel to `SCANTOR_ADMIN_BIND_ADDRESS`, for example
`ssh -L 15672:127.0.0.1:15672 master`.

## 2. Compose conventions

- Every compose file starts with a fixed project name: `name: scantor` for dev and prod, and
  `name: scantor-tests` for tests. The Traefik provider constraint matches
  `com.docker.compose.project=scantor`. Every container scantor creates itself carries the managed label
  `com.docker.compose.project=scantor-managed`, so it can never match ([security](security.md)).
- Settings within a service follow the project order: (1) `build`/`image`; (2) `command`, `entrypoint`,
  `depends_on`, `restart`, `healthcheck`; (3) everything else (`container_name`, `hostname`,
  `working_dir`, `profiles`, `mem_limit`, `stop_grace_period`, `shm_size`, `privileged`, `logging`,
  `labels`); (4) `ports`, `networks`; (5) `volumes`; (6) `environment`, `env_file`. There is a blank line
  between services and between top-level blocks, and none within a service.
- Every service has a `healthcheck` (`lint-compose` enforces it, [testing](testing.md) §11), and so does
  every long-running container scantor creates itself ([architecture](architecture.md) §7). The one-shot
  `data-init` (§4.9) is the exception: it runs once with `restart: "no"`, and every service that depends on
  it waits for `service_completed_successfully`, never for health.
- Every persistent mount takes its source from its `SCANTOR_*_DATA` variable (§5.1; `lint-compose` enforces it
  for the infrastructure services), so operators choose a volume or a host directory per service.
- Variables are interpolated as plain `${VAR}`. **Compose files contain no defaults**, because defaults
  live only in `.env.example`. An alternative value `${VAR:+…}`, used only when `VAR` is set, is no default:
  the dashboard router uses one for its optional subdomain (§7.3). `.env` must be complete; `just init` creates it and merges new variables
  into it (§8.3). Every `just` recipe that starts a stack runs `just init` first. The one exception is the
  image prefix of `docker-compose.prod.yml`, written `${SCANTOR_IMAGE_PREFIX-ghcr.io/lonetis/}` (`-`, not
  `:-`): an unset prefix pulls from GHCR, and an explicitly empty prefix selects locally built images (the
  test runner, [testing](testing.md) §7.3). `docker-compose.tests.yml` is owned by
  [testing](testing.md) §7.1.
- The dev and prod compose files never build images. Every platform image is defined in
  `docker-bake.hcl` ([development](development.md) §10); the dev stack's images are built by `just up`
  before compose starts (§6.2).
- Only the orchestrator gets `env_file: .env`, because it needs nearly everything. Traefik also gets it,
  for the ACME DNS provider credentials (§7.6). Every other service receives an explicit, minimal
  `environment:` list.
- Every master service logs through the shared `x-logging` anchor (`local` driver, 20 MiB × 5 files).
- Named volumes and networks have fixed `name:`s, so containers created outside compose can reference
  them. Compose creates only the networks and volumes that some compose service uses (verified with
  Compose 5.6). The orchestrator therefore ensures the rest at boot (§5).

## 3. Images

| Service | Prod image | Dev image | Source |
|---|---|---|---|
| orchestrator | `${SCANTOR_IMAGE_PREFIX}scantor-orchestrator:${SCANTOR_IMAGE_TAG}` | `scantor-orchestrator-dev:dev` (bake target `orchestrator-dev` = Dockerfile target `dev`; source mounted) | `orchestrator/Dockerfile` (context: repo root) |
| node | `${SCANTOR_IMAGE_PREFIX}scantor:${SCANTOR_IMAGE_TAG}` | `scantor:dev` | root `Dockerfile` |
| mongo | `mongo:9.0` | same | Docker Hub |
| rabbitmq | `rabbitmq:4.4-management` | same | Docker Hub |
| rustfs | `rustfs/rustfs:1.0.3` | same | Docker Hub |
| registry | `registry:3.1.2` | same | Docker Hub |
| mongo-express | `mongo-express:1.0.2-20-alpine3.19` | same | Docker Hub |
| traefik | `traefik:v3.7` | same | Docker Hub |
| cloudflared | `cloudflare/cloudflared:2026.11.1` | same | Docker Hub |
| (spawned) editor | `${SCANTOR_IMAGE_PREFIX}scantor-editor:${SCANTOR_IMAGE_TAG}` | `scantor-editor:dev` | `editor/Dockerfile` target `editor` |
| (spawned) helpers, netpol helper, node resolver and its probe, metrics helper | `${SCANTOR_IMAGE_PREFIX}scantor:${SCANTOR_IMAGE_TAG}` (the node daemon's own image for all but the workspace helpers) | `scantor:dev` | root `Dockerfile` |
| (build base) | `${SCANTOR_IMAGE_PREFIX}scantor-base-{python,js,go}:${SCANTOR_IMAGE_TAG}` | `scantor-base-{python,js,go}:dev` | `connectors/<lang>/Dockerfile` |

- In production `SCANTOR_IMAGE_PREFIX` points at GHCR (`ghcr.io/lonetis/`) and `SCANTOR_IMAGE_TAG`
  selects the release. Pinning a version such as `1.4.0` is recommended over `latest`, which follows the newest
  `main` commit whose tests passed ([development](development.md) §14). The dev compose
  file overrides both, to an empty prefix and the tag `dev`, through `environment:` on the orchestrator.
- Dev images are tagged `dev` without a registry prefix and built by `docker buildx bake`
  ([development](development.md) §10). The dev orchestrator image has its own name
  (`scantor-orchestrator-dev`), so it never collides with the production-style `scantor-orchestrator:dev`
  that the bake `default` group builds for the test runner's prod compose.
- `docker compose pull` updates only the images of compose services (orchestrator, node and therefore
  `scantor`, and the infra services). At boot the orchestrator pulls the editor image in the background
  when the prefix is not empty, so the first editor start does not wait for a 2 GB pull. Base images are
  not compose images: every task and script build asks the registry which digest the base image tag points at
  and pulls the base image when the local copy is absent or outdated, so a moving tag such as `latest` needs no
  manual pull after an upgrade ([tasks](tasks.md) §9.4).
- The orchestrator image contains the `scantor` binary (`/usr/local/bin/scantor`), the built Nuxt output
  and `schemas/` and `docs/guide/` as Nitro server assets (bases `schemas` and `guide`), plus the favicons of
  `brand/favicons/` as public assets and the logos it bundles from `brand/` ([ui](ui.md) §1). Its build
  context is the repo root, so it includes `schemas/`, `docs/` and `brand/`. It has its own Go build stage, so it never
  depends on another image build. The dev orchestrator image has the same Go stage, so it also contains
  the `scantor` binary. Its build-context filter is `orchestrator/Dockerfile.dockerignore`, an allowlist
  (BuildKit reads `<Dockerfile>.dockerignore` next to a Dockerfile instead of the context root's
  `.dockerignore`, and never a `.dockerignore` in a subdirectory); the editor and base images have their own
  `Dockerfile.dockerignore` files likewise ([development](development.md) §10).

## 4. Services

### 4.1 orchestrator

| Aspect | Value |
|---|---|
| command | image default `node .output/server/index.mjs` (prod). Dev: `npm install … && npx nuxt dev --host 0.0.0.0 --port 3000` |
| depends_on | `mongo`, `rabbitmq` and `rustfs` with `condition: service_healthy`. Not `registry`: the registry waits for the orchestrator (§4.5). |
| healthcheck | `wget -qO- http://127.0.0.1:3000/api/health` every 10 s, timeout 5 s, 6 retries, `start_period` 60 s (dev 180 s). `/api/health` is 503 only when MongoDB is down. |
| other | `container_name: scantor-orchestrator`, `mem_limit: ${SCANTOR_ORCHESTRATOR_MEMORY_LIMIT}`, `stop_grace_period: 30s` (components stop at the signal and requeue their jobs, waits and long-polls answer at once, Nitro drains the open requests, then the AMQP and MongoDB clients close; [architecture](architecture.md) §4.1) |
| networks | `scantor` (with `gw_priority: 1`), `scantor-sandbox`, `scantor-scripts`, `scantor-tunnel` (the service name `orchestrator` is its DNS alias on all four). The gateway priority makes `scantor` its default route, so its own outbound traffic (RIPEstat, the DNS lookups of the opt-out refresh, ntfy) never leaves through `scantor-sandbox`, whose bridge carries the built-in node's opt-out table; it needs Compose 2.33 or newer (`lint-compose` checks the setting, [testing](testing.md) §11) |
| ports | 3000 (dashboard), 3001 (editor origin) and 3002 (disclaimer page, only while `SCANTOR_DISCLAIMER_URL` is set) (§1; overlay §6.4) |
| volumes | the host's Docker socket `${SCANTOR_DOCKER_SOCKET}` at `/var/run/docker.sock` (builds, helpers, editors, test runs, script runs, registry GC exec); `scantor-editor-sockets:/run/scantor/editor-sockets`; `scantor-registry-auth:/run/scantor/registry-auth`. **Never `scantor-workspaces`.** |
| env | `env_file: .env` and `COMPOSE_PROFILES=${COMPOSE_PROFILES}`, so the profiles reach the orchestrator also when the shell exports them (the startup guard and the tunnel check read them, §8.2; profiles given with `--profile` stay unknown to it). Dev adds `SCANTOR_IMAGE_PREFIX=`, `SCANTOR_IMAGE_TAG=dev`, `SCANTOR_BUILD_CACHE_MAX_BYTES=0` because the dev stack shares the developer's Docker daemon and its build cache with other projects, and `NODE_ENV=development` |
| process | runs as root inside its container (Docker socket; connects to the editors' 0600 sockets) |

Boot steps are in [architecture](architecture.md) §4.1. In addition, step 6 does the following:

- writes `jwks.json` **and** `http-secret` atomically into `/run/scantor/registry-auth` (§4.5), creating
  the directory when it is missing. A throwaway orchestrator started without that volume (security tests,
  [testing](testing.md)) therefore boots normally; its files are simply unused;
- upserts the built-in node record;
- ensures the Docker network `scantor-egress` and the volumes `scantor-workspaces` and
  `scantor-editor-home` (§5);
- inspects the subnets of `scantor-scripts` (boot step 650, [scripts](scripts.md) §9.3). A stack whose compose file
  lacks the network still boots, but the script runtime API refuses every request (a warning in the log), so
  every script run fails until the orchestrator joins the network.

### 4.2 node (built-in node daemon)

| Aspect | Value |
|---|---|
| command | `["node"]` (the image entrypoint is `scantor`) |
| depends_on | `orchestrator` (`service_healthy`) |
| healthcheck | `/usr/local/bin/scantor node healthcheck` every 30 s, 3 retries, `start_period` 60 s ([nodes](nodes.md) §7.1) |
| other | `container_name: scantor-node`, `stop_grace_period: 30s`. Workers and the node resolver keep running when it stops; it removes its metrics helper ([nodes](nodes.md) §7.5). |
| networks | `scantor` only (reaches `orchestrator:3000`). The workers it creates join `scantor-sandbox`; its node resolver runs on the host network, bound to the `scantor-sandbox` gateway ([nodes](nodes.md) §6.11), and so does its metrics helper, which binds nothing ([nodes](nodes.md) §6.13). Its node metrics describe the master host, the infrastructure services included. |
| volumes | `${SCANTOR_DOCKER_SOCKET}` at `/var/run/docker.sock` |
| env | `SCANTOR_URL=${SCANTOR_INTERNAL_URL}`, `SCANTOR_NODE_BUILTIN=true`, `SCANTOR_SECRET`, `SCANTOR_NODE_MAX_WORKERS=${SCANTOR_BUILTIN_NODE_MAX_WORKERS}`, `SCANTOR_NODE_DIND=${SCANTOR_BUILTIN_NODE_DIND}`, `SCANTOR_NODE_EGRESS_DENY`, `SCANTOR_NODE_PIDS_LIMIT`, `SCANTOR_NODE_SHM_SIZE`, `SCANTOR_NODE_NOFILE`, `SCANTOR_NODE_WORKER_LOG_MAX_SIZE`, `SCANTOR_NODE_WORKER_LOG_MAX_FILES`, `SCANTOR_NODE_IMAGE_RETENTION`, `SCANTOR_NODE_PULL_TIMEOUT`, `SCANTOR_NODE_DNS_MODE`, `SCANTOR_NODE_DNS_UPSTREAMS`, `SCANTOR_NODE_DNS_ROOT_SERVERS`, `SCANTOR_NODE_DNS_LOCAL_DOMAINS`, `SCANTOR_NODE_DNS_CACHE_SIZE`, `SCANTOR_NODE_DNS_MAX_LOOKUPS`, `SCANTOR_NODE_DNS_UPSTREAM_QPS`, `SCANTOR_NODE_DNS_AUTHORITATIVE_QPS`, `SCANTOR_NODE_OVERRIDES`, `SCANTOR_NODE_METRICS_HELPER`, `SCANTOR_LOG_LEVEL`, `SCANTOR_LOG_FORMAT`. The node resolver, daemon override and node metrics variables apply to the built-in node unchanged (no `SCANTOR_BUILTIN_NODE_*` alias) |

### 4.3 mongo

| Aspect | Value |
|---|---|
| command | `["mongod", "--replSet", "rs0", "--keyFile", "/tmp/mongo-keyfile", "--wiredTigerCacheSizeGB", "${SCANTOR_MONGO_CACHE_GB}", "--noscripting", "--slowOpSampleRate", "0", "--bind_ip_all"]` |
| entrypoint | a bash wrapper that writes a fresh random keyFile (`openssl rand -base64 756`, mode 400) and then `exec docker-entrypoint.sh "$@"`. A single-member replica set needs a keyFile with `--auth` but never compares it with anything. |
| depends_on | `data-init` (`service_completed_successfully`, §4.9) |
| healthcheck | `mongosh` as root: `try { rs.status().ok } catch (e) { rs.initiate({_id: 'rs0', members: [{_id: 0, host: 'mongo:27017'}]}).ok }`. This initiates the replica set on first start and reports health. Interval 5 s, timeout 10 s, 12 retries, `start_period` 30 s, `start_interval` 2 s. |
| other | `container_name: scantor-mongo`, `user: mongodb` (uid 999: the image entrypoint then skips its `chown` and `gosu`, which a filesystem that refuses `chown` would fail; `data-init` prepared the directories), `mem_limit: ${SCANTOR_MONGO_MEMORY_LIMIT}`. The member host `mongo:27017` is stored in the replica-set config, so **never rename the service**. |
| networks | `scantor` |
| ports | `${SCANTOR_ADMIN_BIND_ADDRESS}:${SCANTOR_MONGO_PORT}:27017` (overlay §6.4) |
| volumes | `${SCANTOR_MONGO_DATA}:/data/db`, `${SCANTOR_MONGO_CONFIG_DATA}:/data/configdb` (default the volumes `scantor-mongo-data`, `scantor-mongo-config`, §5.1) |
| env | `MONGO_INITDB_ROOT_USERNAME=${SCANTOR_MONGO_USER}`, `MONGO_INITDB_ROOT_PASSWORD=${SCANTOR_MONGO_PASSWORD}`. **Applied only at first init.** |
| labels | Traefik TCP router `mongo`, enabled only by `traefik.enable=${SCANTOR_EXPOSE_MONGO}` (§7.3) |

- The orchestrator connects with `SCANTOR_MONGO_URL` (the in-network replica-set URL with `authSource=admin`)
  as `SCANTOR_MONGO_USER`, which is the root user, because it must create `scantor_query` and the
  analytics user.
- `--noscripting` disables `$where`, `$function` and `$accumulator` server-wide ([api](api.md) §5.2).
- `--slowOpSampleRate 0` keeps slow operations out of the MongoDB log ([security](security.md) MC-11): a slow-operation
  line carries the whole command, for example the session token of a better-auth session insert or lookup, and the
  Community server cannot redact it. To diagnose slow queries, enable the profiler for a while with
  `db.setProfilingLevel(1, { slowms: 100, sampleRate: 1 })`: it writes to `system.profile`, but the sample rate also
  applies to the log, so the log carries those commands again until `db.setProfilingLevel(0, { sampleRate: 0 })` or a
  restart of the container.
- While `SCANTOR_EXPOSE_MONGO=true` or `SCANTOR_MONGO_EXPRESS_READONLY=true` (the shipped value), the
  orchestrator also ensures a read-only analytics user `SCANTOR_MONGO_ANALYTICS_USER` /
  `SCANTOR_MONGO_ANALYTICS_PASSWORD` (role `read` on `SCANTOR_MONGO_DB`) at boot. The MongoDB TCP router
  (§7.3) and a read-only mongo-express (§4.7) connect with it. Direct database access bypasses per-user
  scoping and is for admins only.
- External clients need `tls=true&directConnection=true` through Traefik, and `directConnection=true` on
  the admin port.

### 4.4 rabbitmq

| Aspect | Value |
|---|---|
| healthcheck | `rabbitmq-diagnostics -q check_port_connectivity`, interval 10 s, timeout 10 s, 6 retries, `start_period` 30 s. Do not use `check_local_alarms`, because an alarm is no reason to restart. |
| depends_on | `data-init` (`service_completed_successfully`, §4.9) |
| other | `container_name: scantor-rabbitmq`, `hostname: rabbitmq` (**required**: the data directory is keyed by node name, so without a fixed hostname every container recreation starts an empty broker), `user: rabbitmq` (uid 999, as for mongo), `mem_limit: ${SCANTOR_RABBITMQ_MEMORY_LIMIT}` |
| networks | `scantor`, `scantor-sandbox` (master workers reach `rabbitmq:5672`) |
| ports | AMQP on `SCANTOR_BIND_ADDRESS`, management on `SCANTOR_ADMIN_BIND_ADDRESS` (§1; overlay §6.4) |
| volumes | `${SCANTOR_RABBITMQ_DATA}:/var/lib/rabbitmq` (default the volume `scantor-rabbitmq-data`, §5.1) |
| env | `RABBITMQ_DEFAULT_USER=${SCANTOR_RABBITMQ_USER}` and `RABBITMQ_DEFAULT_PASS=${SCANTOR_RABBITMQ_PASSWORD}` (**first boot only**); `RABBITMQ_ENABLED_PLUGINS=rabbitmq_management` with `RABBITMQ_ENABLED_PLUGINS_FILE=/var/lib/rabbitmq/enabled_plugins` (below); `RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS` (below) |
| labels | HTTP router `rabbitmq` (management, forwardAuth); TCP router `amqp` (§7.3) |

`RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS` sets the broker configuration without a config file:

```
-rabbit max_message_size 4194304
-rabbit vm_memory_high_watermark {absolute,"${SCANTOR_RABBITMQ_MEMORY_WATERMARK}"}
-rabbit disk_free_limit {absolute,"${SCANTOR_RABBITMQ_DISK_FREE_LIMIT}"}
-rabbit consumer_timeout 1800000
-rabbit anonymous_login_user none
-rabbit auth_mechanisms ['PLAIN','AMQPLAIN']
```

The settings and their reasons are in [queue](queue.md) §2 (verified on RabbitMQ 4.4.0). Both size
variables use the byte-size syntax of [architecture](architecture.md) §10 (`1536MiB`, `5GiB`).

- The vhost `scantor`, exchanges and global queues are ensured idempotently by the orchestrator at boot
  ([queue](queue.md); scantor defines no RabbitMQ policies). There is no definitions file, because it
  would carry secrets and would suppress the default user.
- Only the management plugin runs. The `-management` image also enables the Prometheus plugin, whose
  endpoint (`:15692/metrics`, including `/metrics/per-object` with the depth and consumers of every scan
  queue) answers without credentials; rabbitmq is attached to `scantor-sandbox`, so every master worker and
  editor could read it ([security](security.md) SB-5). `RABBITMQ_ENABLED_PLUGINS` replaces the image's
  plugin list at every boot; RabbitMQ writes it to the enabled-plugins file first, and the image's
  `/etc/rabbitmq/enabled_plugins` is not writable for the broker, so `RABBITMQ_ENABLED_PLUGINS_FILE` moves
  that file into the data volume (verified on RabbitMQ 4.4: without it the broker fails to boot). A listener
  bound to the container's loopback is no alternative, because `check_port_connectivity` (the healthcheck)
  dials every listener through the node's host name.
- Do not set any deprecated `RABBITMQ_*_FILE` or `RABBITMQ_SSL_*` variable; the entrypoint exits with an
  error on them.

### 4.5 registry

| Aspect | Value |
|---|---|
| entrypoint | a `sh` wrapper that waits until `/run/scantor/registry-auth/jwks.json` and `http-secret` exist and are not empty (logging every 2 s), exports `REGISTRY_HTTP_SECRET` from `http-secret`, then `exec /entrypoint.sh /etc/distribution/config.yml` |
| healthcheck | `wget -qO- http://127.0.0.1:5001/debug/health` (the debug listener; `/v2/` answers 401 with token auth), interval 10 s, timeout 5 s, 6 retries, `start_period` 180 s |
| other | `container_name: scantor-registry` (the registry GC execs into this name, §14.1) |
| networks | `scantor` |
| ports | `${SCANTOR_BIND_ADDRESS}:${SCANTOR_REGISTRY_PORT}:5000` (§1 loopback rule) |
| volumes | `${SCANTOR_REGISTRY_DATA}:/var/lib/registry` (default the volume `scantor-registry-data`, §5.1), `scantor-registry-auth:/run/scantor/registry-auth:ro` |
| env | `OTEL_TRACES_EXPORTER=none`, `REGISTRY_LOG_LEVEL=info`, `REGISTRY_HTTP_RELATIVEURLS=true`, `REGISTRY_STORAGE_DELETE_ENABLED=true`, `REGISTRY_AUTH_TOKEN_REALM=${SCANTOR_PUBLIC_URL}/api/registry/token`, `REGISTRY_AUTH_TOKEN_SERVICE=scantor-registry`, `REGISTRY_AUTH_TOKEN_ISSUER=scantor`, `REGISTRY_AUTH_TOKEN_JWKS=/run/scantor/registry-auth/jwks.json` |
| labels | HTTP router `registry` without forwardAuth: token auth protects it (§7.3) |

- The healthcheck fails until the orchestrator has written the key files and the wrapper has started the
  registry. The `start_period` of 180 s covers a cold orchestrator boot (the orchestrator's own is 60 s,
  dev 180 s), so meanwhile the registry is reported `starting`, not `unhealthy`. It is identical in both
  compose files (§6.2: the infrastructure services are identical). Nothing waits on `service_healthy` of
  the registry. `just up` still polls the orchestrator's health instead of using `docker compose up
  --wait`, because the first dev start installs `node_modules`, which can outlast the dev orchestrator's
  start period.
- The JWKS is read only at registry start. After `SCANTOR_SECRET` changes, restart the registry
  (`docker compose restart registry`, in development `just restart registry`). The orchestrator logs a reminder when it rewrites a JWKS whose
  `kid` changed.
- `REGISTRY_HTTP_SECRET` signs upload state. It is derived (HKDF label `registry-http`, §8.1), so it is
  stable across restarts without another secret in `.env`.
- The realm must be reachable from the Docker daemon of every node, including the master's own host
  daemon (§15).
- Filesystem storage keeps blobs out of RustFS and out of Node. The S3 backend is a future extension.

### 4.6 rustfs

| Aspect | Value |
|---|---|
| healthcheck | `curl -fsS http://127.0.0.1:9000/health/ready`, interval 10 s, timeout 5 s, 6 retries, `start_period` 20 s |
| depends_on | `data-init` (`service_completed_successfully`, §4.9) |
| other | `container_name: scantor-rustfs`. The image runs as uid 10001; `data-init` gives it the data directory. |
| networks | `scantor`, `scantor-sandbox` (master workers PUT presigned URLs to `rustfs:9000`), `scantor-scripts` (script runs read and upload through presigned URLs of `rustfs:9000`) |
| ports | S3 on `SCANTOR_BIND_ADDRESS`, console on `SCANTOR_ADMIN_BIND_ADDRESS` (§1; overlay §6.4) |
| volumes | `${SCANTOR_RUSTFS_DATA}:/data` (default the volume `scantor-rustfs-data`, §5.1) |
| env | `RUSTFS_ACCESS_KEY=${SCANTOR_S3_ACCESS_KEY}`, `RUSTFS_SECRET_KEY=${SCANTOR_S3_SECRET_KEY}`, `RUSTFS_OBS_LOG_DIRECTORY=` (empty: log to stdout), `RUSTFS_OBS_LOGGER_LEVEL=info`, `RUSTFS_CHECK_UPDATE=false`, `RUSTFS_CONSOLE_CORS_ALLOWED_ORIGINS=${SCANTOR_RUSTFS_CONSOLE_URL}`, `RUSTFS_BROWSER_REDIRECT_URL=${SCANTOR_RUSTFS_CONSOLE_URL}` |
| labels | HTTP router `s3` (no forwardAuth: SigV4 and presigned URLs, Host preserved); HTTP router `rustfs` (console, forwardAuth, redirect `/` → `/rustfs/console/`) |

- The bucket `SCANTOR_S3_BUCKET`, its CORS (dashboard origin only) and its lifecycle rules are ensured by
  the orchestrator at boot ([data model](data-model.md) §9).
- RustFS exits on an empty key, so a missing `.env` value fails loudly.
- Presigned URLs embed the host they were signed for: internal `http://rustfs:9000` for the built-in
  node, `SCANTOR_S3_PUBLIC_URL` for everyone else. Proxies must preserve `Host`, never re-encode bodies,
  and keep upstream keep-alive below 75 s. Traefik does all of this by default. Serve S3 at the root of
  its own host, never under a path prefix.

### 4.7 mongo-express

| Aspect | Value |
|---|---|
| command | `["mongo-express"]` |
| entrypoint | a bash wrapper that picks the database identity: when `ME_CONFIG_OPTIONS_READONLY` is `true` (case-insensitive, as mongo-express reads it) it uses `READONLY_MONGODB_URL` with `ME_CONFIG_MONGODB_ENABLE_ADMIN=false`, otherwise `ROOT_MONGODB_URL` with `ME_CONFIG_MONGODB_ENABLE_ADMIN=true`; it unsets both URLs, exports `ME_CONFIG_MONGODB_URL` and then `exec /sbin/tini -- /docker-entrypoint.sh "$@"` |
| depends_on | `mongo` and `orchestrator` (both `service_healthy`: the orchestrator ensures the analytics user at boot) |
| healthcheck | `wget -qO- http://127.0.0.1:8081/status` (answers without auth), interval 30 s, 3 retries |
| other | `container_name: scantor-mongo-express` |
| networks | `scantor` |
| ports | `${SCANTOR_ADMIN_BIND_ADDRESS}:${SCANTOR_MONGO_EXPRESS_PORT}:8081` (overlay §6.4) |
| env | `READONLY_MONGODB_URL=mongodb://${SCANTOR_MONGO_ANALYTICS_USER}:${SCANTOR_MONGO_ANALYTICS_PASSWORD}@mongo:27017/${SCANTOR_MONGO_DB}?authSource=admin&directConnection=true`, `ROOT_MONGODB_URL=mongodb://${SCANTOR_MONGO_USER}:${SCANTOR_MONGO_PASSWORD}@mongo:27017/?authSource=admin&directConnection=true`, `ME_CONFIG_BASICAUTH=true`, `ME_CONFIG_BASICAUTH_USERNAME=${SCANTOR_MONGO_EXPRESS_USER}`, `ME_CONFIG_BASICAUTH_PASSWORD=${SCANTOR_MONGO_EXPRESS_PASSWORD}`, `ME_CONFIG_SITE_COOKIESECRET=${SCANTOR_MONGO_EXPRESS_SECRET}`, `ME_CONFIG_SITE_SESSIONSECRET=${SCANTOR_MONGO_EXPRESS_SECRET}`, `ME_CONFIG_OPTIONS_READONLY=${SCANTOR_MONGO_EXPRESS_READONLY}` |
| labels | HTTP router `mongo-express` with forwardAuth |

It stays in the default stack (decisions §8) but is bound to the admin address, read-only by default, and
behind forwardAuth plus its own basic auth. Its own `readOnly` option only hides the write controls: its
add-database and add-collection routes still write. Read-only therefore also means the analytics
user (§4.3), so MongoDB itself refuses every write, and mongo-express shows only `SCANTOR_MONGO_DB`
without server status, because that user may not run `serverStatus`. The root URL leaves the process
environment before mongo-express starts. `SCANTOR_MONGO_EXPRESS_READONLY=false` connects it as the root
user with every database and the server status. It is an unmaintained Node 20 app that renders
attacker-influenced data, so never publish it any other way. Secrets in the URLs must be URL-safe;
`just init` generates hex values.

### 4.8 traefik (profile `traefik`)

| Aspect | Value |
|---|---|
| command | CLI flags only (§7.1). Because flags are given, any `TRAEFIK_*` variables are ignored. |
| healthcheck | `traefik healthcheck --ping`, interval 10 s, 3 retries |
| other | `container_name: scantor-traefik`, `profiles: [traefik]` |
| networks | `scantor` |
| ports | `${SCANTOR_TRAEFIK_BIND_ADDRESS}:${SCANTOR_HTTP_PORT}:80`, `${SCANTOR_TRAEFIK_BIND_ADDRESS}:${SCANTOR_HTTPS_PORT}:443` |
| volumes | `${SCANTOR_DOCKER_SOCKET}:/var/run/docker.sock:ro`, `${SCANTOR_TRAEFIK_ACME_DATA}:/acme` (default the volume `scantor-traefik-acme`, §5.1), `./traefik/dynamic:/etc/traefik/dynamic:ro` (file-provider dynamic configuration, empty by default, §7.4) |
| env | `env_file: .env` (DNS provider credentials such as `CF_DNS_API_TOKEN`, §7.6) |
| labels | the dashboard router and the shared `scantor-tools-auth` forwardAuth middleware (§7.5) |

### 4.9 data-init (one-shot)

| Aspect | Value |
|---|---|
| image | `alpine:3.24` |
| command | `sh -euc` with one `own <dir> <uid> [tree]` call per data location: mongo's two directories and RabbitMQ's to uid 999 with `tree`, RustFS's to uid 10001 without |
| restart | `"no"`: it runs once per `up` and exits 0; mongo, rabbitmq and rustfs start only after it (`service_completed_successfully`), so it has no healthcheck (§2) |
| other | `container_name: scantor-data-init`, `network_mode: none` |
| volumes | `${SCANTOR_MONGO_DATA}:/data/mongo`, `${SCANTOR_MONGO_CONFIG_DATA}:/data/mongo-config`, `${SCANTOR_RABBITMQ_DATA}:/data/rabbitmq`, `${SCANTOR_RUSTFS_DATA}:/data/rustfs` |

`own` does what the mongo and RabbitMQ entrypoints did as root, once, so those services run as their own users:
when the directory belongs to the uid already, or `chown` to it succeeds, `tree` also gives it every entry that
belongs to another uid (`find ! -user <uid> -exec chown`). RustFS gets only its directory: it writes everything
below itself, and walking millions of objects at every start would be slow. A filesystem that refuses `chown`, such as NFS under rootless Docker
(§10.1), gets mode 0777 on the directory instead, with a log line, and `data-init` fails only when even `chmod` is
refused. Keep such a directory below a parent that other host users cannot enter.

### 4.10 cloudflared (profile `cloudflare-tunnel`)

The connector of the optional Cloudflare Tunnel (§10.2): it serves the tunnel URL (`SCANTOR_TUNNEL_URL`) by
forwarding its requests to `orchestrator:3000`, and the disclaimer page by forwarding the requests of the disclaimer
host to `orchestrator:3002` (a second route, §10.3).

| Aspect | Value |
|---|---|
| command | `["tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:20241", "run"]` (the image entrypoint is `cloudflared`; `run` without `--token` reads the token from `TUNNEL_TOKEN`, so it never shows in the process list) |
| depends_on | `orchestrator` (`service_healthy`) |
| healthcheck | `["CMD", "cloudflared", "tunnel", "--metrics", "127.0.0.1:20241", "ready"]` in exec form (the image is distroless, without a shell), interval 10 s, timeout 5 s, 6 retries, `start_period` 30 s; `ready` succeeds once a connection to Cloudflare's edge is up |
| other | `container_name: scantor-cloudflared`, `profiles: [cloudflare-tunnel]` |
| networks | `scantor-tunnel` only, which no service but the orchestrator joins (§5): cloudflared reaches the orchestrator's listeners and nothing else, so a route that someone adds in the Cloudflare account cannot reach MongoDB, RabbitMQ, the registry, the admin GUIs or the built-in node. Never `scantor`, `scantor-sandbox` or `scantor-scripts`. `lint-compose` enforces this ([testing](testing.md) §11). |
| ports | none inbound: it connects outbound to Cloudflare's edge on port 7844 (UDP for QUIC, TCP for the http2 fallback; §10.2) |
| volumes | none: a remotely managed tunnel keeps its routes at Cloudflare |
| env | `TUNNEL_TOKEN=${SCANTOR_CLOUDFLARE_TUNNEL_TOKEN}` only (no `env_file`, so it sees no other secret) |

- The metrics listener is bound to the container's loopback. Inside a container cloudflared would otherwise listen
  on `0.0.0.0:20241`, so `/metrics` and `/ready` would answer the orchestrator on `scantor-tunnel`; `tunnel ready`
  needs the address explicitly anyway. The image runs as uid 65532 and never updates itself; a new version comes with the
  pinned image ([development](development.md) §11).
- The orchestrator recognises a tunnel request by its socket peer, the address the service name `cloudflared`
  resolves to (looked up again periodically and after a miss, because the address changes when the container is
  recreated), together with the tunnel host in `Host`; one without the other gets 421 ([auth](auth.md) §4.5). Only
  addresses on a network the orchestrator is attached to count, outside `scantor-sandbox` and `scantor-scripts`:
  while no container answers to the name, Docker's DNS forwards it to the host's resolvers, and a LAN host called
  `cloudflared` must not become the tunnel's peer. The service name is fixed, so no variable names it.
- An empty or wrong token makes cloudflared exit, and compose restarts it in a loop while the container stays
  unhealthy; nothing restarts a container because of its health. The orchestrator refuses to start while
  `COMPOSE_PROFILES` contains `cloudflare-tunnel` and both `SCANTOR_TUNNEL_URL` and `SCANTOR_DISCLAIMER_URL` are
  empty (§8.2). It knows the profiles only
  from `COMPOSE_PROFILES` (in `.env` or exported in the shell): enable the profile there, never with
  `docker compose --profile cloudflare-tunnel`, which starts cloudflared past that check.

## 5. Networks and volumes

| Network | Created by | Members | Properties |
|---|---|---|---|
| `scantor` | compose | all master services except cloudflared | bridge; the orchestrator's attachment has `gw_priority: 1`, so it is the orchestrator's default route (§4.1) |
| `scantor-sandbox` | compose (used by orchestrator, rabbitmq, rustfs) | + master workers, editors | bridge, inter-container traffic on (workers must reach the three services). Never attach mongo, mongo-express, registry, traefik, cloudflared or the node daemon. Its bridge is in the built-in node's opt-out table ([nodes](nodes.md) §9.3), and the disclaimer listener refuses form submissions from its subnets |
| `scantor-egress` | orchestrator boot (`NetworkCreate`, idempotent) | git workspace helpers, test-run containers | bridge, `com.docker.network.bridge.enable_icc=false`, managed labels, no services; its bridge is in the built-in node's opt-out table |
| `scantor-scripts` | compose (`name: scantor-scripts`, `internal: true`; used by orchestrator and rustfs) | + script-run containers | bridge without a route off the host: script runs reach only `orchestrator:3000` (`SCANTOR_INTERNAL_URL`) and `rustfs:9000` (`SCANTOR_S3_INTERNAL_URL`). Never attach other services (cloudflared included). The orchestrator reads its subnets at boot for the peer check of `/api/script-runtime/*` |
| `scantor-tunnel` | compose (`name: scantor-tunnel`; used by the orchestrator) | + cloudflared (profile `cloudflare-tunnel`) | plain bridge, not internal (cloudflared needs egress to Cloudflare's edge). Exactly the orchestrator and cloudflared (in the test stack the stand-in tunnel, [testing](testing.md) §7.3): the routes of a remotely managed tunnel live in the Cloudflare account, which scantor cannot check, so the network keeps any route from reaching more than the orchestrator's listeners, which refuse foreign hosts with 421 (`lint-compose`) |
| `scantor-workers` | remote node daemon | remote workers | bridge, `enable_icc=false` ([nodes](nodes.md) §6.8) |

| Volume | Created by | Mounted into | Content | Back up? | Location (§5.1) |
|---|---|---|---|---|---|
| `scantor-mongo-data`, `scantor-mongo-config` | compose | mongo | database | **yes** (§12) | `SCANTOR_MONGO_DATA`, `SCANTOR_MONGO_CONFIG_DATA` |
| `scantor-rabbitmq-data` | compose | rabbitmq | queues, users, definitions | optional | `SCANTOR_RABBITMQ_DATA` |
| `scantor-rustfs-data` | compose | rustfs | bucket (snapshots, files, exports, uploads, logs, script-run sources and outputs) | **yes** | `SCANTOR_RUSTFS_DATA` |
| `scantor-registry-data` | compose | registry | task images | **yes** | `SCANTOR_REGISTRY_DATA` |
| `scantor-registry-auth` | compose | orchestrator (rw), registry (ro) | `jwks.json`, `http-secret` (derived; regenerated at boot) | no | — |
| `scantor-editor-sockets` | compose | orchestrator (whole), editors (subpath `<userId>`) | code-server unix sockets | no | — |
| `scantor-traefik-acme` | compose | traefik | `acme.json` (certificates, ACME account) | optional | `SCANTOR_TRAEFIK_ACME_DATA` |
| `scantor-workspaces` | orchestrator boot (`VolumeCreate`, idempotent) | editors (subpath `<userId>`, plus `groups/<groupId>` for each group of the user) and workspace helpers (the subpath of one space: `<userId>` or `groups/<groupId>`); `prepare` and the `init`/`purge` helpers of a user (whole); `move` and the `init`/`purge` helpers of a group (only this volume, whole) | personal workspaces (`<userId>/`) and group workspaces (`groups/<groupId>/`) | **yes** | `SCANTOR_WORKSPACES_DATA` |
| `scantor-editor-home` | orchestrator boot | editors (subpath `<userId>`); `prepare` and the `init`/`purge` helpers of a user (whole) | per-user editor home (settings, shell history, caches); groups have none | yes | `SCANTOR_EDITOR_HOME_DATA` |
| `scantor-orchestrator-node-modules` | compose (dev only) | dev orchestrator | Linux `node_modules` kept off the host | no | — |
| `scantor-test-runner-docker` | compose (tests only) | test runner | the DinD daemon's `/var/lib/docker` | no | — |
| `scantor-test-runner-node-modules` | compose (tests only) | test runner | the runner's `node_modules` | no | — |

Docker volume subpaths must exist before a container can mount them (verified: `cannot access path …
no such file or directory`). The orchestrator creates the `<userId>` directories of both volumes and the
`groups/<groupId>` directories of `scantor-workspaces` through the `init` helper ([editor](editor.md) §9.4), and the
socket directories directly in `scantor-editor-sockets`. Deleting a group removes its `groups/<groupId>` directory
(the `groupDelete` job's `purge` helper); deleting a user removes only the user's own `<userId>` directories, never a
group workspace.
`docker compose down -v` removes the compose-created volumes, including the database. It never removes
`scantor-workspaces` or `scantor-editor-home`, because compose did not create them, nor any data in a host directory (§5.1).

### 5.1 Data locations

Each service with persistent data has a `SCANTOR_*_DATA` variable (the "Location" column above; documented in
the "DATA LOCATIONS" section of `.env.example`). Its default is the named volume of the same name. An absolute
host path stores that service's data in the directory instead, set per service: for example MongoDB on
`/mnt/disk1/mongo`, RabbitMQ on `/mnt/disk2/rabbitmq` and everything else in volumes.

| Volumes | Mechanism | The directory |
|---|---|---|
| compose volumes (mongo, rabbitmq, rustfs, registry, traefik) | the variable is the mount source (`${SCANTOR_MONGO_DATA}:/data/db`): a volume name mounts the declared volume, a path is a bind mount; `lint-compose` keeps every persistent mount of these services on its variable ([testing](testing.md) §11) | is created by Docker when missing (owned by root) |
| `scantor-workspaces`, `scantor-editor-home` | the orchestrator creates the volume at boot (step `docker-objects`), bound to the directory (local driver, `type=none`, `o=bind`, `device=<path>`), because editors and helpers mount volume subpaths, which bind mounts cannot do | must exist before the orchestrator starts (`sudo mkdir -p <path>`); the root `prepare` helper gives it to uid 1000 (mode 0711), or makes it sticky and writable for everyone (1777) where the filesystem refuses `chown`, and the `init` helper creates its `<userId>` directories and, in `scantor-workspaces`, the `groups/<groupId>` directories ([editor](editor.md) §9.4) |

Ownership: mongo and RabbitMQ run as uid 999 and RustFS as uid 10001; the one-shot `data-init` (§4.9) gives
their directories to those uids before they start, or makes a directory world-writable where the filesystem
refuses `chown`. The registry and Traefik run as root. Prefer local filesystems: MongoDB and RabbitMQ in particular
are not meant for network filesystems such as NFS.

A changed value never moves data. Moving a service to a directory:

1. Stop the service (`docker compose stop mongo`; for workspaces and editor homes,
   stop the orchestrator and every editor container).
2. Copy the volume's content:
   `docker run --rm -v scantor-mongo-data:/from:ro -v /mnt/disk1/mongo:/to alpine:3.24 cp -a /from/. /to/`.
3. Set the variable in `.env` and start again (`docker compose up -d`). For the two
   orchestrator volumes, remove the old volume first (`docker volume rm scantor-workspaces`): the orchestrator
   refuses to start while an existing volume is not at the location its variable names (a plain volume while a
   path is set, or another directory), naming the volume and this procedure, because switching silently would hide
   the data. Compose volumes switch without a check, and the old volume stays until removed.

Backups (§12) and `just backup` read the configured locations. `just prune` and `down -v` never delete a host
directory; removing `scantor-workspaces` or `scantor-editor-home` with `docker volume rm` keeps the files in a bound
directory as well.

## 6. The compose files

### 6.1 `docker-compose.prod.yml`

```yaml
name: scantor

x-logging: &logging
  driver: local
  options:
    max-size: 20m
    max-file: "5"

services:
  orchestrator:
    image: ${SCANTOR_IMAGE_PREFIX-ghcr.io/lonetis/}scantor-orchestrator:${SCANTOR_IMAGE_TAG}
    depends_on:
      mongo:
        condition: service_healthy
      rabbitmq:
        condition: service_healthy
      rustfs:
        condition: service_healthy
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/api/health"]
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 60s
    container_name: scantor-orchestrator
    mem_limit: ${SCANTOR_ORCHESTRATOR_MEMORY_LIMIT}
    stop_grace_period: 30s
    logging: *logging
    labels:
      - traefik.enable=true
      - traefik.http.routers.scantor.rule=Host(`${SCANTOR_DASHBOARD_SUBDOMAIN:+${SCANTOR_DASHBOARD_SUBDOMAIN}.}${SCANTOR_DOMAIN}`)
      - traefik.http.routers.scantor.service=scantor
      - traefik.http.services.scantor.loadbalancer.server.port=3000
      - traefik.http.routers.scantor-root.rule=Host(`${SCANTOR_DOMAIN}`)
      - traefik.http.routers.scantor-root.priority=1
      - traefik.http.routers.scantor-root.service=scantor
      - traefik.http.routers.scantor-root.middlewares=scantor-root-redirect
      - traefik.http.middlewares.scantor-root-redirect.redirectregex.regex=^https?://[^/]+(.*)$$
      - traefik.http.middlewares.scantor-root-redirect.redirectregex.replacement=${SCANTOR_PUBLIC_URL}$${1}
      - traefik.http.routers.scantor-editor.rule=Host(`editor.${SCANTOR_DOMAIN}`)
      - traefik.http.routers.scantor-editor.service=scantor-editor
      - traefik.http.services.scantor-editor.loadbalancer.server.port=3001
      - traefik.http.routers.scantor-disclaimer.rule=Host(`disclaimer.${SCANTOR_DOMAIN}`)
      - traefik.http.routers.scantor-disclaimer.service=scantor-disclaimer
      - traefik.http.services.scantor-disclaimer.loadbalancer.server.port=3002
    networks:
      # gw_priority: the default route uses `scantor`, never scantor-sandbox, whose bridge carries the opt-out table
      scantor:
        gw_priority: 1
      scantor-sandbox:
      scantor-scripts:
      scantor-tunnel:
    volumes:
      - ${SCANTOR_DOCKER_SOCKET}:/var/run/docker.sock
      - scantor-editor-sockets:/run/scantor/editor-sockets
      - scantor-registry-auth:/run/scantor/registry-auth
    environment:
      - COMPOSE_PROFILES=${COMPOSE_PROFILES}
    env_file:
      - .env

  node:
    image: ${SCANTOR_IMAGE_PREFIX-ghcr.io/lonetis/}scantor:${SCANTOR_IMAGE_TAG}
    command: ["node"]
    depends_on:
      orchestrator:
        condition: service_healthy
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "/usr/local/bin/scantor", "node", "healthcheck"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 60s
    container_name: scantor-node
    stop_grace_period: 30s
    logging: *logging
    networks:
      - scantor
    volumes:
      - ${SCANTOR_DOCKER_SOCKET}:/var/run/docker.sock
    environment:
      - SCANTOR_URL=${SCANTOR_INTERNAL_URL}
      - SCANTOR_NODE_BUILTIN=true
      - SCANTOR_SECRET=${SCANTOR_SECRET}
      - SCANTOR_NODE_MAX_WORKERS=${SCANTOR_BUILTIN_NODE_MAX_WORKERS}
      - SCANTOR_NODE_DIND=${SCANTOR_BUILTIN_NODE_DIND}
      - SCANTOR_NODE_EGRESS_DENY=${SCANTOR_NODE_EGRESS_DENY}
      - SCANTOR_NODE_PIDS_LIMIT=${SCANTOR_NODE_PIDS_LIMIT}
      - SCANTOR_NODE_SHM_SIZE=${SCANTOR_NODE_SHM_SIZE}
      - SCANTOR_NODE_NOFILE=${SCANTOR_NODE_NOFILE}
      - SCANTOR_NODE_WORKER_LOG_MAX_SIZE=${SCANTOR_NODE_WORKER_LOG_MAX_SIZE}
      - SCANTOR_NODE_WORKER_LOG_MAX_FILES=${SCANTOR_NODE_WORKER_LOG_MAX_FILES}
      - SCANTOR_NODE_IMAGE_RETENTION=${SCANTOR_NODE_IMAGE_RETENTION}
      - SCANTOR_NODE_PULL_TIMEOUT=${SCANTOR_NODE_PULL_TIMEOUT}
      - SCANTOR_NODE_DNS_MODE=${SCANTOR_NODE_DNS_MODE}
      - SCANTOR_NODE_DNS_UPSTREAMS=${SCANTOR_NODE_DNS_UPSTREAMS}
      - SCANTOR_NODE_DNS_ROOT_SERVERS=${SCANTOR_NODE_DNS_ROOT_SERVERS}
      - SCANTOR_NODE_DNS_LOCAL_DOMAINS=${SCANTOR_NODE_DNS_LOCAL_DOMAINS}
      - SCANTOR_NODE_DNS_CACHE_SIZE=${SCANTOR_NODE_DNS_CACHE_SIZE}
      - SCANTOR_NODE_DNS_MAX_LOOKUPS=${SCANTOR_NODE_DNS_MAX_LOOKUPS}
      - SCANTOR_NODE_DNS_UPSTREAM_QPS=${SCANTOR_NODE_DNS_UPSTREAM_QPS}
      - SCANTOR_NODE_DNS_AUTHORITATIVE_QPS=${SCANTOR_NODE_DNS_AUTHORITATIVE_QPS}
      - SCANTOR_NODE_OVERRIDES=${SCANTOR_NODE_OVERRIDES}
      - SCANTOR_NODE_METRICS_HELPER=${SCANTOR_NODE_METRICS_HELPER}
      - SCANTOR_LOG_LEVEL=${SCANTOR_LOG_LEVEL}
      - SCANTOR_LOG_FORMAT=${SCANTOR_LOG_FORMAT}

  data-init:
    image: alpine:3.24
    # Gives each data directory to the uid its service runs as (mongo and rabbitmq 999, RustFS 10001), so those
    # services run as their own users; with "tree" also every entry below it, as the mongo and RabbitMQ entrypoints
    # did as root (never for the RustFS objects). A filesystem that refuses chown, such as NFS under rootless Docker,
    # gets mode 0777 on the directory instead (docs/deployment.md §4.9).
    command:
      - sh
      - -euc
      - |
        own() {
          dir="$$1" uid="$$2"
          if [ "$$(stat -c %u "$$dir")" = "$$uid" ] || chown "$$uid:$$uid" "$$dir" 2>/dev/null; then
            if [ "$${3-}" = tree ]; then
              find "$$dir" ! -user "$$uid" -exec chown "$$uid:$$uid" {} + || echo "data-init: some entries of $$dir keep their owner"
            fi
          elif chmod 0777 "$$dir" 2>/dev/null || [ "$$(stat -c %a "$$dir")" = 777 ]; then
            echo "data-init: $$dir refuses chown to uid $$uid; it is world-writable (mode 0777) instead"
          else
            echo "data-init: $$dir cannot be made writable for uid $$uid: chown and chmod fail" >&2
            exit 1
          fi
        }
        own /data/mongo 999 tree
        own /data/mongo-config 999 tree
        own /data/rabbitmq 999 tree
        own /data/rustfs 10001
    restart: "no"
    container_name: scantor-data-init
    logging: *logging
    network_mode: none
    volumes:
      - ${SCANTOR_MONGO_DATA}:/data/mongo
      - ${SCANTOR_MONGO_CONFIG_DATA}:/data/mongo-config
      - ${SCANTOR_RABBITMQ_DATA}:/data/rabbitmq
      - ${SCANTOR_RUSTFS_DATA}:/data/rustfs

  mongo:
    image: mongo:9.0
    command: ["mongod", "--replSet", "rs0", "--keyFile", "/tmp/mongo-keyfile", "--wiredTigerCacheSizeGB", "${SCANTOR_MONGO_CACHE_GB}", "--noscripting", "--slowOpSampleRate", "0", "--bind_ip_all"]
    entrypoint:
      - bash
      - -c
      - |
        set -euo pipefail
        # a restarted container still holds the read-only key of its previous run, which uid 999 cannot overwrite
        rm -f /tmp/mongo-keyfile
        openssl rand -base64 756 > /tmp/mongo-keyfile
        chmod 400 /tmp/mongo-keyfile
        exec docker-entrypoint.sh "$$@"
      - mongo-entrypoint
    depends_on:
      data-init:
        condition: service_completed_successfully
    restart: unless-stopped
    healthcheck:
      test:
        - CMD-SHELL
        - >-
          mongosh --quiet -u "$$MONGO_INITDB_ROOT_USERNAME" -p "$$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin
          --eval "try { rs.status().ok } catch (e) { rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'mongo:27017' }] }).ok }"
      interval: 5s
      timeout: 10s
      retries: 12
      start_period: 30s
      start_interval: 2s
    container_name: scantor-mongo
    user: mongodb
    mem_limit: ${SCANTOR_MONGO_MEMORY_LIMIT}
    logging: *logging
    labels:
      - traefik.enable=${SCANTOR_EXPOSE_MONGO}
      - traefik.tcp.routers.mongo.rule=HostSNI(`mongo.${SCANTOR_DOMAIN}`)
      - traefik.tcp.routers.mongo.entrypoints=websecure
      - traefik.tcp.routers.mongo.tls=true
      - traefik.tcp.routers.mongo.tls.certresolver=${SCANTOR_TRAEFIK_CERT_RESOLVER}
      - traefik.tcp.routers.mongo.service=mongo
      - traefik.tcp.services.mongo.loadbalancer.server.port=27017
    networks:
      - scantor
    volumes:
      - ${SCANTOR_MONGO_DATA}:/data/db
      - ${SCANTOR_MONGO_CONFIG_DATA}:/data/configdb
    environment:
      - MONGO_INITDB_ROOT_USERNAME=${SCANTOR_MONGO_USER}
      - MONGO_INITDB_ROOT_PASSWORD=${SCANTOR_MONGO_PASSWORD}

  rabbitmq:
    image: rabbitmq:4.4-management
    depends_on:
      data-init:
        condition: service_completed_successfully
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "rabbitmq-diagnostics", "-q", "check_port_connectivity"]
      interval: 10s
      timeout: 10s
      retries: 6
      start_period: 30s
    container_name: scantor-rabbitmq
    hostname: rabbitmq
    user: rabbitmq
    mem_limit: ${SCANTOR_RABBITMQ_MEMORY_LIMIT}
    logging: *logging
    labels:
      - traefik.enable=true
      - traefik.http.routers.rabbitmq.rule=Host(`rabbitmq.${SCANTOR_DOMAIN}`)
      - traefik.http.routers.rabbitmq.service=rabbitmq
      - traefik.http.routers.rabbitmq.middlewares=scantor-tools-auth@docker
      - traefik.http.services.rabbitmq.loadbalancer.server.port=15672
      - traefik.tcp.routers.amqp.rule=HostSNI(`amqp.${SCANTOR_DOMAIN}`)
      - traefik.tcp.routers.amqp.entrypoints=websecure
      - traefik.tcp.routers.amqp.tls=true
      - traefik.tcp.routers.amqp.tls.certresolver=${SCANTOR_TRAEFIK_CERT_RESOLVER}
      - traefik.tcp.routers.amqp.service=amqp
      - traefik.tcp.services.amqp.loadbalancer.server.port=5672
    networks:
      - scantor
      - scantor-sandbox
    volumes:
      - ${SCANTOR_RABBITMQ_DATA}:/var/lib/rabbitmq
    environment:
      - RABBITMQ_DEFAULT_USER=${SCANTOR_RABBITMQ_USER}
      - RABBITMQ_DEFAULT_PASS=${SCANTOR_RABBITMQ_PASSWORD}
      - RABBITMQ_ENABLED_PLUGINS=rabbitmq_management
      - RABBITMQ_ENABLED_PLUGINS_FILE=/var/lib/rabbitmq/enabled_plugins
      - "RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS=-rabbit max_message_size 4194304 -rabbit vm_memory_high_watermark {absolute,\"${SCANTOR_RABBITMQ_MEMORY_WATERMARK}\"} -rabbit disk_free_limit {absolute,\"${SCANTOR_RABBITMQ_DISK_FREE_LIMIT}\"} -rabbit consumer_timeout 1800000 -rabbit anonymous_login_user none -rabbit auth_mechanisms ['PLAIN','AMQPLAIN']"

  rustfs:
    image: rustfs/rustfs:1.0.3
    depends_on:
      data-init:
        condition: service_completed_successfully
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:9000/health/ready"]
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 20s
    container_name: scantor-rustfs
    logging: *logging
    labels:
      - traefik.enable=true
      - traefik.http.routers.s3.rule=Host(`s3.${SCANTOR_DOMAIN}`)
      - traefik.http.routers.s3.service=s3
      - traefik.http.services.s3.loadbalancer.server.port=9000
      - traefik.http.routers.rustfs.rule=Host(`rustfs.${SCANTOR_DOMAIN}`)
      - traefik.http.routers.rustfs.service=rustfs
      - traefik.http.routers.rustfs.middlewares=scantor-tools-auth@docker,rustfs-console-root
      - traefik.http.middlewares.rustfs-console-root.redirectregex.regex=^https://([^/]+)/?$$
      - traefik.http.middlewares.rustfs-console-root.redirectregex.replacement=https://$${1}/rustfs/console/
      - traefik.http.services.rustfs.loadbalancer.server.port=9001
    networks:
      - scantor
      - scantor-sandbox
      - scantor-scripts
    volumes:
      - ${SCANTOR_RUSTFS_DATA}:/data
    environment:
      - RUSTFS_ACCESS_KEY=${SCANTOR_S3_ACCESS_KEY}
      - RUSTFS_SECRET_KEY=${SCANTOR_S3_SECRET_KEY}
      - RUSTFS_OBS_LOG_DIRECTORY=
      - RUSTFS_OBS_LOGGER_LEVEL=info
      - RUSTFS_CHECK_UPDATE=false
      - RUSTFS_CONSOLE_CORS_ALLOWED_ORIGINS=${SCANTOR_RUSTFS_CONSOLE_URL}
      - RUSTFS_BROWSER_REDIRECT_URL=${SCANTOR_RUSTFS_CONSOLE_URL}

  registry:
    image: registry:3.1.2
    entrypoint:
      - sh
      - -c
      - |
        until [ -s /run/scantor/registry-auth/jwks.json ] && [ -s /run/scantor/registry-auth/http-secret ]; do
          echo "registry: waiting for the orchestrator to write /run/scantor/registry-auth"
          sleep 2
        done
        REGISTRY_HTTP_SECRET="$$(cat /run/scantor/registry-auth/http-secret)"
        export REGISTRY_HTTP_SECRET
        exec /entrypoint.sh /etc/distribution/config.yml
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:5001/debug/health"]
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 180s
    container_name: scantor-registry
    logging: *logging
    labels:
      - traefik.enable=true
      - traefik.http.routers.registry.rule=Host(`registry.${SCANTOR_DOMAIN}`)
      - traefik.http.routers.registry.service=registry
      - traefik.http.services.registry.loadbalancer.server.port=5000
    ports:
      - "${SCANTOR_BIND_ADDRESS}:${SCANTOR_REGISTRY_PORT}:5000"
    networks:
      - scantor
    volumes:
      - ${SCANTOR_REGISTRY_DATA}:/var/lib/registry
      - scantor-registry-auth:/run/scantor/registry-auth:ro
    environment:
      - OTEL_TRACES_EXPORTER=none
      - REGISTRY_LOG_LEVEL=info
      - REGISTRY_HTTP_RELATIVEURLS=true
      - REGISTRY_STORAGE_DELETE_ENABLED=true
      - REGISTRY_AUTH_TOKEN_REALM=${SCANTOR_PUBLIC_URL}/api/registry/token
      - REGISTRY_AUTH_TOKEN_SERVICE=scantor-registry
      - REGISTRY_AUTH_TOKEN_ISSUER=scantor
      - REGISTRY_AUTH_TOKEN_JWKS=/run/scantor/registry-auth/jwks.json

  mongo-express:
    image: mongo-express:1.0.2-20-alpine3.19
    command: ["mongo-express"]
    # Read-only connects as the analytics user (role read, ensured by the orchestrator at boot), so no request
    # can write; the unused URL leaves the environment before mongo-express starts.
    entrypoint:
      - bash
      - -c
      - |
        set -euo pipefail
        if [ "$${ME_CONFIG_OPTIONS_READONLY,,}" = true ]; then
          ME_CONFIG_MONGODB_URL="$$READONLY_MONGODB_URL"
          ME_CONFIG_MONGODB_ENABLE_ADMIN=false
        else
          ME_CONFIG_MONGODB_URL="$$ROOT_MONGODB_URL"
          ME_CONFIG_MONGODB_ENABLE_ADMIN=true
        fi
        unset READONLY_MONGODB_URL ROOT_MONGODB_URL
        export ME_CONFIG_MONGODB_URL ME_CONFIG_MONGODB_ENABLE_ADMIN
        exec /sbin/tini -- /docker-entrypoint.sh "$$@"
      - mongo-express-entrypoint
    depends_on:
      mongo:
        condition: service_healthy
      orchestrator:
        condition: service_healthy
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:8081/status"]
      interval: 30s
      timeout: 5s
      retries: 3
    container_name: scantor-mongo-express
    logging: *logging
    labels:
      - traefik.enable=true
      - traefik.http.routers.mongo-express.rule=Host(`mongo-express.${SCANTOR_DOMAIN}`)
      - traefik.http.routers.mongo-express.service=mongo-express
      - traefik.http.routers.mongo-express.middlewares=scantor-tools-auth@docker
      - traefik.http.services.mongo-express.loadbalancer.server.port=8081
    networks:
      - scantor
    environment:
      - READONLY_MONGODB_URL=mongodb://${SCANTOR_MONGO_ANALYTICS_USER}:${SCANTOR_MONGO_ANALYTICS_PASSWORD}@mongo:27017/${SCANTOR_MONGO_DB}?authSource=admin&directConnection=true
      - ROOT_MONGODB_URL=mongodb://${SCANTOR_MONGO_USER}:${SCANTOR_MONGO_PASSWORD}@mongo:27017/?authSource=admin&directConnection=true
      - ME_CONFIG_BASICAUTH=true
      - ME_CONFIG_BASICAUTH_USERNAME=${SCANTOR_MONGO_EXPRESS_USER}
      - ME_CONFIG_BASICAUTH_PASSWORD=${SCANTOR_MONGO_EXPRESS_PASSWORD}
      - ME_CONFIG_SITE_COOKIESECRET=${SCANTOR_MONGO_EXPRESS_SECRET}
      - ME_CONFIG_SITE_SESSIONSECRET=${SCANTOR_MONGO_EXPRESS_SECRET}
      - ME_CONFIG_OPTIONS_READONLY=${SCANTOR_MONGO_EXPRESS_READONLY}

  traefik:
    image: traefik:v3.7
    command:
      - --global.checknewversion=false
      - --global.sendanonymoususage=false
      - --ping=true
      - --log.level=${SCANTOR_TRAEFIK_LOG_LEVEL}
      - --accesslog=${SCANTOR_TRAEFIK_ACCESS_LOG}
      - --api.dashboard=true
      - --api.insecure=false
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --providers.docker.network=scantor
      - --providers.docker.constraints=Label(`com.docker.compose.project`,`scantor`)
      - --providers.file.directory=/etc/traefik/dynamic
      - --providers.file.watch=true
      - --entrypoints.web.address=:80
      - --entrypoints.web.http.redirections.entrypoint.to=:${SCANTOR_HTTPS_PORT}
      - --entrypoints.web.http.redirections.entrypoint.scheme=https
      - --entrypoints.websecure.address=:443
      - --entrypoints.websecure.asdefault=true
      - --entrypoints.websecure.http.tls=true
      - --entrypoints.websecure.http.tls.certresolver=${SCANTOR_TRAEFIK_CERT_RESOLVER}
      - --entrypoints.websecure.http.tls.domains[0].main=${SCANTOR_DOMAIN}
      - --entrypoints.websecure.http.tls.domains[0].sans=*.${SCANTOR_DOMAIN}
      - --entrypoints.websecure.transport.respondingTimeouts.readTimeout=${SCANTOR_TRAEFIK_READ_TIMEOUT}
      - --certificatesresolvers.acme.acme.email=${SCANTOR_ACME_EMAIL}
      - --certificatesresolvers.acme.acme.storage=/acme/acme.json
      - --certificatesresolvers.acme.acme.caserver=${SCANTOR_ACME_CA_SERVER}
      - --certificatesresolvers.acme.acme.dnschallenge.provider=${SCANTOR_ACME_DNS_PROVIDER}
      - --certificatesresolvers.acme.acme.dnschallenge.resolvers=${SCANTOR_ACME_DNS_RESOLVERS}
      - --certificatesresolvers.acme.acme.dnschallenge.propagation.delaybeforechecks=${SCANTOR_ACME_DNS_DELAY}
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "traefik", "healthcheck", "--ping"]
      interval: 10s
      timeout: 5s
      retries: 3
    container_name: scantor-traefik
    profiles:
      - traefik
    logging: *logging
    labels:
      - traefik.enable=true
      - traefik.http.routers.traefik.rule=Host(`traefik.${SCANTOR_DOMAIN}`)
      - traefik.http.routers.traefik.service=api@internal
      - traefik.http.routers.traefik.middlewares=scantor-tools-auth@docker
      - traefik.http.middlewares.scantor-tools-auth.forwardauth.address=http://orchestrator:3000/api/tools/forward-auth
      - traefik.http.middlewares.scantor-tools-auth.forwardauth.authResponseHeaders=X-Scantor-User
      - traefik.http.middlewares.scantor-tools-auth.forwardauth.trustForwardHeader=false
      - traefik.http.middlewares.scantor-tools-auth.forwardauth.maxResponseBodySize=65536
    ports:
      - "${SCANTOR_TRAEFIK_BIND_ADDRESS}:${SCANTOR_HTTP_PORT}:80"
      - "${SCANTOR_TRAEFIK_BIND_ADDRESS}:${SCANTOR_HTTPS_PORT}:443"
    networks:
      - scantor
    volumes:
      - ${SCANTOR_DOCKER_SOCKET}:/var/run/docker.sock:ro
      - ${SCANTOR_TRAEFIK_ACME_DATA}:/acme
      - ./traefik/dynamic:/etc/traefik/dynamic:ro
    env_file:
      - .env

  cloudflared:
    image: cloudflare/cloudflared:2026.11.1
    command: ["tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:20241", "run"]
    depends_on:
      orchestrator:
        condition: service_healthy
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "cloudflared", "tunnel", "--metrics", "127.0.0.1:20241", "ready"]
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 30s
    container_name: scantor-cloudflared
    profiles:
      - cloudflare-tunnel
    logging: *logging
    networks:
      - scantor-tunnel
    environment:
      - TUNNEL_TOKEN=${SCANTOR_CLOUDFLARE_TUNNEL_TOKEN}

volumes:
  scantor-mongo-data:
    name: scantor-mongo-data
  scantor-mongo-config:
    name: scantor-mongo-config
  scantor-rabbitmq-data:
    name: scantor-rabbitmq-data
  scantor-rustfs-data:
    name: scantor-rustfs-data
  scantor-registry-data:
    name: scantor-registry-data
  scantor-registry-auth:
    name: scantor-registry-auth
  scantor-editor-sockets:
    name: scantor-editor-sockets
  scantor-traefik-acme:
    name: scantor-traefik-acme

networks:
  scantor:
    name: scantor
  scantor-sandbox:
    name: scantor-sandbox
  scantor-scripts:
    name: scantor-scripts
    internal: true
  scantor-tunnel:
    name: scantor-tunnel
```

Notes on the YAML:

- `$$` escapes a literal `$` for compose. The Traefik redirect regex and replacement, the mongo
  entrypoint `"$$@"`, and the healthcheck variables are evaluated in the container, not by compose.
- Labels of services are inert while Traefik is not running.
- `traefik` and `cloudflared` are the only profiled services; each starts only when `COMPOSE_PROFILES` names its
  profile (`traefik`, `cloudflare-tunnel`), and both can run together.
- Traefik hostnames are fixed subdomains of `SCANTOR_DOMAIN` (§7.3). The admin-tool hosts must match the
  redirect targets and the forwardAuth host allowlist of [auth](auth.md) §11.
- `./traefik/dynamic/` ships in the repository (empty except for a `.gitkeep`; the file provider reads
  only `*.yml`, `*.yaml` and `*.toml`) and is resolved relative to the compose file.

### 6.2 `docker-compose.dev.yml`

Identical to production for `mongo`, `rabbitmq`, `rustfs`, `registry`, `mongo-express`, `traefik` and
`cloudflared` (copy them verbatim; the `compose-lint` security spec asserts that these services are identical in
both files, [testing](testing.md)). The file has no `build:` sections. `just up` first builds every dev image
with `docker buildx bake --load dev` (bake group `dev` of `docker-bake.hcl`, tag `dev`, no registry prefix, layer cache
reused, so unchanged images take seconds; [development](development.md) §10) and then runs
`docker compose -f docker-compose.dev.yml -f docker-compose.ports.yml up -d`, which recreates every container whose image changed. The
differences:

```yaml
name: scantor

x-logging: &logging
  driver: local
  options:
    max-size: 20m
    max-file: "5"

services:
  orchestrator:
    image: scantor-orchestrator-dev:dev
    command: ["sh", "-c", "npm install --no-audit --no-fund && exec npx nuxt dev --host 0.0.0.0 --port 3000"]
    depends_on:
      mongo:
        condition: service_healthy
      rabbitmq:
        condition: service_healthy
      rustfs:
        condition: service_healthy
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/api/health"]
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 180s
    container_name: scantor-orchestrator
    working_dir: /app/orchestrator
    mem_limit: ${SCANTOR_DEV_ORCHESTRATOR_MEMORY_LIMIT}
    stop_grace_period: 30s
    logging: *logging
    labels:
      - traefik.enable=true
      - traefik.http.routers.scantor.rule=Host(`${SCANTOR_DASHBOARD_SUBDOMAIN:+${SCANTOR_DASHBOARD_SUBDOMAIN}.}${SCANTOR_DOMAIN}`)
      - traefik.http.routers.scantor.service=scantor
      - traefik.http.services.scantor.loadbalancer.server.port=3000
      - traefik.http.routers.scantor-root.rule=Host(`${SCANTOR_DOMAIN}`)
      - traefik.http.routers.scantor-root.priority=1
      - traefik.http.routers.scantor-root.service=scantor
      - traefik.http.routers.scantor-root.middlewares=scantor-root-redirect
      - traefik.http.middlewares.scantor-root-redirect.redirectregex.regex=^https?://[^/]+(.*)$$
      - traefik.http.middlewares.scantor-root-redirect.redirectregex.replacement=${SCANTOR_PUBLIC_URL}$${1}
      - traefik.http.routers.scantor-editor.rule=Host(`editor.${SCANTOR_DOMAIN}`)
      - traefik.http.routers.scantor-editor.service=scantor-editor
      - traefik.http.services.scantor-editor.loadbalancer.server.port=3001
      - traefik.http.routers.scantor-disclaimer.rule=Host(`disclaimer.${SCANTOR_DOMAIN}`)
      - traefik.http.routers.scantor-disclaimer.service=scantor-disclaimer
      - traefik.http.services.scantor-disclaimer.loadbalancer.server.port=3002
    networks:
      # gw_priority: the default route uses `scantor`, never scantor-sandbox, whose bridge carries the opt-out table
      scantor:
        gw_priority: 1
      scantor-sandbox:
      scantor-scripts:
      scantor-tunnel:
    volumes:
      - .:/app
      - scantor-orchestrator-node-modules:/app/orchestrator/node_modules
      - ${SCANTOR_DOCKER_SOCKET}:/var/run/docker.sock
      - scantor-editor-sockets:/run/scantor/editor-sockets
      - scantor-registry-auth:/run/scantor/registry-auth
    environment:
      - SCANTOR_IMAGE_PREFIX=
      - SCANTOR_IMAGE_TAG=dev
      - SCANTOR_BUILD_CACHE_MAX_BYTES=0
      - NODE_ENV=development
      - COMPOSE_PROFILES=${COMPOSE_PROFILES}
    env_file:
      - .env

  node:
    image: scantor:dev
    command: ["node"]
    # depends_on, restart, healthcheck, container_name, stop_grace_period, logging, networks,
    # volumes and environment: exactly as in docker-compose.prod.yml

  # mongo, rabbitmq, rustfs, registry, mongo-express, traefik, cloudflared: verbatim copies from docker-compose.prod.yml

volumes:
  scantor-orchestrator-node-modules:
    name: scantor-orchestrator-node-modules
  # + every volume of docker-compose.prod.yml

networks:
  scantor:
    name: scantor
  scantor-sandbox:
    name: scantor-sandbox
  scantor-scripts:
    name: scantor-scripts
    internal: true
  scantor-tunnel:
    name: scantor-tunnel
```

What hot reload covers:

| Change | Effect in dev |
|---|---|
| `orchestrator/**` (UI, Nitro server) | Nuxt dev server hot reload / Nitro restart (source mounted at `/app`) |
| `schemas/**`, `docs/guide/**` | read from the mounted source through Nitro server assets; Nitro restarts |
| Go code (`cmd/`, `internal/`) | `just up`: bake rebuilds `scantor:dev` and `scantor-orchestrator-dev:dev` (both have a Go build stage) from cache, and compose recreates `orchestrator` and `node`. No host-built binary is mounted. Workers started afterwards get the new runtime from the new node daemon; running workers keep theirs until they are recreated. |
| connectors, editor | `just up` (or `just build-images <target>` for a single image); new revisions and test runs use the new base images; editors use the new image at their next start |

- The dev orchestrator image (`orchestrator/Dockerfile` target `dev`, bake target `orchestrator-dev`) is
  Node 26 with the `scantor` binary built in a Go stage. The Nuxt source is mounted at `/app` for hot
  reload; its dependencies are installed into the named `node_modules` volume at container start, so
  Linux/musl modules never touch the host.
- `nuxt dev` (Vite, the Nitro builder and the app) needs far more memory than the production server: its
  heap holds about 600 MiB at rest and about 800 MiB after a full Nuxt restart (a new file under
  `server/plugins/`, a `nuxt.config.ts` change), which overflows the heap Node derives from a 2 GiB limit. The
  container's limit is therefore `SCANTOR_DEV_ORCHESTRATOR_MEMORY_LIMIT`, not
  `SCANTOR_ORCHESTRATOR_MEMORY_LIMIT`; Node sizes its heap from it.
- Vite answers 403 to a `Host` it does not know (its DNS-rebinding guard). `nuxt.config.ts` allows the hosts
  of `SCANTOR_INTERNAL_URL` (the built-in node dials `http://orchestrator:3000`), `SCANTOR_PUBLIC_URL` and
  `SCANTOR_TUNNEL_URL` (cloudflared keeps the tunnel host), and `host.docker.internal`, which the containerized
  CLI (`just cli`) dials for a localhost `SCANTOR_URL` (on Docker Desktop the host gateway, on a Linux Docker
  Engine the host's loopback through the shim's host network, [development](development.md) §6); `localhost`,
  `*.localhost` and IP addresses always pass.
- `SCANTOR_PUBLIC_URL` stays a localhost URL. The browser, the host Docker daemon (registry
  realm) and the CLI on the host all reach it there.
- The built-in node runs its node resolver in the Docker host's network namespace (on Docker Desktop, its VM),
  bound to the `scantor-sandbox` gateway. Like the workers it survives `just down`; the daemon of the next `just up`
  adopts it, or replaces it when `scantor-sandbox` got another gateway, and `just prune` removes it
  ([nodes](nodes.md) §6.11.9).
- Traefik also works locally: `COMPOSE_PROFILES=traefik`, `SCANTOR_DOMAIN=scantor.localhost` (browsers
  resolve `*.localhost` to loopback), self-signed certificate, and the URL variables changed per §7.7.
  The `traefik` profile makes the deployment public for the startup guard (§8.2), so run `just init`
  (random secrets) or set `SCANTOR_ALLOW_INSECURE_DEFAULTS=true`.
- A Cloudflare Tunnel works against the dev stack too (§10.2; the same `cloudflared` service and profile), and
  makes it public for the startup guard as well. Under `nuxt dev` the socket has no peer address, so the
  orchestrator recognises a tunnel request by its `Host` alone: in the dev stack the classification is advisory,
  as the peer check of the script runtime API is ([scripts](scripts.md) §9.3). Verify it on the test stack.

### 6.3 `docker-compose.tests.yml`

[testing](testing.md) §7 owns this file, the runner image, its entrypoint and the `SCANTOR_TEST_*`
variables. The properties this document relies on:

- One privileged Docker-in-Docker runner (`scantor-test-runner`) without published ports. Its
  `/var/lib/docker` is the named volume `scantor-test-runner-docker`, because overlay2 cannot nest on the
  container rootfs; the volume also caches images and build layers between runs.
- The runner builds the images with `docker buildx bake` (tag `dev`) and starts the **real**
  `docker-compose.prod.yml` and `docker-compose.ports.yml` (§6.4; the suite reads RabbitMQ's management API
  through its loopback port) with `SCANTOR_IMAGE_PREFIX=` (empty), `SCANTOR_IMAGE_TAG=dev` and the pull
  policy of [testing](testing.md) §7.4 (phase 7), plus the override `tests/docker/stack.tests.yml`.
- The stack runs with `--project-directory /run/scantor-test`, so the production file's relative paths
  (`env_file: .env` and the `./traefik/dynamic` mount of §7.4) resolve to generated test files: a
  directory holding the test CA's wildcard certificate and a `tls.yml` that makes it the default
  certificate ([testing](testing.md) §7.3). `stack.tests.yml` only adds the fixtures server, the remote
  node pair, the stand-in Cloudflare Tunnel (service `tunnel`, network alias `cloudflared` on `scantor-tunnel`,
  [testing](testing.md) §7.3; the real `cloudflared` service stays off) and test settings; it adds no Traefik mount and uses no relative
  paths. Nodes and workers trust the test CA through `SCANTOR_CA_CERT`. Nothing disables certificate verification ([nodes](nodes.md) §11).

### 6.4 `docker-compose.ports.yml`

The overlay with every direct host port except Traefik's and the registry's. It only adds `ports` to services
of `docker-compose.prod.yml` (`lint-compose` enforces both, [testing](testing.md) §11). The documented commands
are plain `docker compose …`, because `COMPOSE_FILE` in `.env` names the files: by default
`docker-compose.prod.yml:docker-compose.ports.yml`; behind Traefik `docker-compose.prod.yml` alone, so only
Traefik faces the network. No variable can remove a compose `ports` entry, and on a host with several users
every loopback port is reachable by all of them and may collide with theirs, which is why the ports live in a
file of their own. The dev recipes layer the same overlay over `docker-compose.dev.yml` (`dev_compose` in the
`justfile`), and the test runner over `docker-compose.prod.yml` (§6.3).

```yaml
# Direct host ports of the master (docs/deployment.md §6.4): every published port except Traefik's and the registry's,
# which stay in docker-compose.prod.yml. COMPOSE_FILE in .env layers this file over docker-compose.prod.yml by
# default; behind Traefik, leave it out (COMPOSE_FILE=docker-compose.prod.yml) so only Traefik faces the network.

services:
  orchestrator:
    ports:
      - "${SCANTOR_BIND_ADDRESS}:${SCANTOR_PORT}:3000"
      - "${SCANTOR_BIND_ADDRESS}:${SCANTOR_EDITOR_PORT}:3001"
      - "${SCANTOR_BIND_ADDRESS}:${SCANTOR_DISCLAIMER_PORT}:3002"

  mongo:
    ports:
      - "${SCANTOR_ADMIN_BIND_ADDRESS}:${SCANTOR_MONGO_PORT}:27017"

  rabbitmq:
    ports:
      - "${SCANTOR_BIND_ADDRESS}:${SCANTOR_AMQP_PORT}:5672"
      - "${SCANTOR_ADMIN_BIND_ADDRESS}:${SCANTOR_RABBITMQ_MANAGEMENT_PORT}:15672"

  rustfs:
    ports:
      - "${SCANTOR_BIND_ADDRESS}:${SCANTOR_S3_PORT}:9000"
      - "${SCANTOR_ADMIN_BIND_ADDRESS}:${SCANTOR_RUSTFS_CONSOLE_PORT}:9001"

  mongo-express:
    ports:
      - "${SCANTOR_ADMIN_BIND_ADDRESS}:${SCANTOR_MONGO_EXPRESS_PORT}:8081"
```

## 7. Traefik

### 7.1 Static configuration

Traefik is configured only with the CLI flags in §6.1. With flags present, Traefik ignores `TRAEFIK_*`
variables, and the flags interpolate scantor variables from `.env`. The docker provider:

- `exposedbydefault=false`: only services with `traefik.enable=true` are routed;
- `network=scantor`: the network Traefik dials, because several services are on two networks;
- `constraints=Label(com.docker.compose.project, scantor)`: only containers of this compose project.
  Workers, editors and helpers carry `com.docker.compose.project=scantor-managed` and
  `traefik.enable=false` as run-time labels, so user images cannot claim routes even with hostile
  `LABEL`s ([security](security.md)).

The file provider (`--providers.file.directory=/etc/traefik/dynamic`, `watch=true`) reads dynamic
configuration from the read-only mount `./traefik/dynamic`. It is empty by default and only ever holds TLS
settings, such as an operator-provided default certificate (§7.4). Routers are never defined there.

### 7.2 Entrypoints

| Entrypoint | Address | Behaviour |
|---|---|---|
| `web` | `:80` | permanent redirect to the published HTTPS port `:${SCANTOR_HTTPS_PORT}`, scheme https (with 443 the URL carries no port, as a redirect to `websecure` would; another port, such as 10443 on a rootless host, stays in the URL) |
| `websecure` | `:443` | `asdefault`; TLS for every HTTP router through the entrypoint (`http.tls=true`, certresolver, wildcard domains); TCP routers with `HostSNI` share the port and are matched first by the TLS ClientHello SNI; `respondingTimeouts.readTimeout=${SCANTOR_TRAEFIK_READ_TIMEOUT}`, because the default of 60 s for the whole request body breaks large S3 uploads |

### 7.3 Routers

| Router | Kind | Rule | Target | Middlewares |
|---|---|---|---|---|
| `scantor` | HTTP | `Host(${SCANTOR_DASHBOARD_SUBDOMAIN:+${SCANTOR_DASHBOARD_SUBDOMAIN}.}${SCANTOR_DOMAIN})`: `<domain>`, or `<subdomain>.<domain>` when `SCANTOR_DASHBOARD_SUBDOMAIN` is set | orchestrator:3000 | – (the app authenticates; security headers come from Nitro) |
| `scantor-root` | HTTP | `Host(${SCANTOR_DOMAIN})`, `priority=1` | orchestrator:3000 | `scantor-root-redirect` (redirectregex to `${SCANTOR_PUBLIC_URL}` with the path and query kept). Without a dashboard subdomain its rule equals that of `scantor`, whose default priority (the rule length) wins, so it never matches. |
| `scantor-editor` | HTTP | `Host(editor.${SCANTOR_DOMAIN})` | orchestrator:3001 | – (editor cookie, [editor](editor.md)) |
| `scantor-disclaimer` | HTTP | `Host(disclaimer.${SCANTOR_DOMAIN})` | orchestrator:3002 | – (anonymous; the disclaimer listener checks the host name itself and serves only the page, §10.3). Without `SCANTOR_DISCLAIMER_URL` the port is closed and Traefik answers 502 |
| `registry` | HTTP | `Host(registry.${SCANTOR_DOMAIN})` | registry:5000 | – (token auth) |
| `s3` | HTTP | `Host(s3.${SCANTOR_DOMAIN})` | rustfs:9000 | – (SigV4; Host preserved) |
| `rustfs` | HTTP | `Host(rustfs.${SCANTOR_DOMAIN})` | rustfs:9001 | `scantor-tools-auth`, `rustfs-console-root` |
| `rabbitmq` | HTTP | `Host(rabbitmq.${SCANTOR_DOMAIN})` | rabbitmq:15672 | `scantor-tools-auth` |
| `mongo-express` | HTTP | `Host(mongo-express.${SCANTOR_DOMAIN})` | mongo-express:8081 | `scantor-tools-auth` |
| `traefik` | HTTP | `Host(traefik.${SCANTOR_DOMAIN})` | `api@internal` | `scantor-tools-auth` |
| `amqp` | TCP | `HostSNI(amqp.${SCANTOR_DOMAIN})`, `tls=true` (terminated) | rabbitmq:5672 | – |
| `mongo` | TCP | `HostSNI(mongo.${SCANTOR_DOMAIN})`, `tls=true` | mongo:27017 | – (only with `SCANTOR_EXPOSE_MONGO=true`) |

- The subdomains are fixed, not configurable, except the dashboard's (`SCANTOR_DASHBOARD_SUBDOMAIN`; empty means
  the bare domain). Its value must be one DNS label and none of the fixed hosts (`disclaimer` included), or the
  orchestrator refuses to start. With Traefik the disclaimer page is served only at `disclaimer.<domain>`; a tunnel
  route may give it any other host name (§10.3). The four admin-tool hosts (`traefik.`, `rabbitmq.`,
  `mongo-express.`, `rustfs.`) are also the redirect targets of `createToolsSession` and the
  `X-Forwarded-Host` allowlist of `toolsForwardAuth` ([auth](auth.md) §11, [api](api.md) §4.18).

- TCP clients must send SNI: they must connect by hostname, never by IP. Without SNI the connection falls
  through to the HTTP routers.
- AMQP clients connect with `amqps://amqp.<domain>:443` and MongoDB clients with
  `mongodb://…@mongo.<domain>:443/?tls=true&directConnection=true&authSource=admin`.
- AMQP heartbeats stay on: the entrypoint read timeout does not apply to routed TCP streams, but NAT boxes
  in front of nodes do drop idle connections.
- The registry and S3 must sit at the root of their own host. Docker image references cannot carry a path
  prefix, and S3 signatures cover the path.
- The Cloudflare Tunnel has no router and bypasses Traefik on purpose: cloudflared dials `orchestrator:3000`
  directly (§10.2) and shares no network with Traefik. Through Traefik the orchestrator would see Traefik as the
  socket peer and Traefik's entrypoints would overwrite the client address in `X-Forwarded-For`. Traefik and the
  tunnel run side by side, and the tunnel host is never one of the hosts above, so Traefik answers it with 404.

### 7.4 Certificates (ACME DNS-01, wildcard, self-signed fallback)

- One resolver named `acme` is always declared: DNS-01 with provider `${SCANTOR_ACME_DNS_PROVIDER}`
  (Cloudflare is the primary, tested provider), resolvers `${SCANTOR_ACME_DNS_RESOLVERS}` (public resolvers, so split-horizon
  DNS does not break propagation checks), and a delay before checks.
- The entrypoint requests **one wildcard certificate**: `domains[0].main=${SCANTOR_DOMAIN}`,
  `sans=*.${SCANTOR_DOMAIN}`. That avoids leaking every hostname to Certificate Transparency logs and
  covers the TCP routers too (they use the store certificate selected by SNI).
- `SCANTOR_TRAEFIK_CERT_RESOLVER=acme` enables ACME. **Empty** means no resolver: Traefik
  serves its built-in self-signed "TRAEFIK DEFAULT CERT" without errors (verified). That certificate
  changes on every Traefik start and cannot be trusted with a CA, so it is only for local use and tests.
  Remote nodes need ACME, a private ACME CA (`SCANTOR_ACME_CA_SERVER` plus `SCANTOR_CA_CERT` on nodes), or
  a private network ([nodes](nodes.md) §11).
- `SCANTOR_ACME_CA_SERVER` selects the ACME directory: Let's Encrypt production, its staging URL while
  testing (rate limits), or a private ACME CA. `SCANTOR_ACME_EMAIL` may stay empty.
- **Operator-provided certificate** (no ACME): put the certificate and key plus a `tls.yml` into
  `./traefik/dynamic/` and leave `SCANTOR_TRAEFIK_CERT_RESOLVER` empty. The file sets the default
  certificate of the default store:

  ```yaml
  tls:
    stores:
      default:
        defaultCertificate:
          certFile: /etc/traefik/dynamic/wildcard.crt
          keyFile: /etc/traefik/dynamic/wildcard.key
  ```

  The certificate must cover `${SCANTOR_DOMAIN}` and `*.${SCANTOR_DOMAIN}`. The test stack uses exactly
  this mechanism with a throwaway test CA ([testing](testing.md) §7.3).
- If ACME fails, Traefik keeps serving previously issued certificates, then the default certificate. It
  never stops routing.

### 7.5 forwardAuth for admin GUIs

The middleware `scantor-tools-auth` is declared once, on the Traefik service:

| Option | Value |
|---|---|
| `address` | `http://orchestrator:3000/api/tools/forward-auth` ([api](api.md) §4.18) |
| `authResponseHeaders` | `X-Scantor-User` |
| `trustForwardHeader` | `false` |
| `maxResponseBodySize` | `65536` |

`trustForwardHeader=false` makes Traefik build the `X-Forwarded-*` headers of the auth request from the
request itself, so the `X-Forwarded-Host` that forward-auth checks against the tool hosts cannot be
spoofed by the client.

Flow: an admin opens "Admin tools" in the UI → `GET /api/tools/session?target=rabbitmq` (session only)
sets `scantor_tools` (`Domain=${SCANTOR_DOMAIN}`, Secure, HttpOnly, SameSite=Lax, 8 h) and redirects
to `https://rabbitmq.${SCANTOR_DOMAIN}/`. Traefik then calls forward-auth with the cookie. A valid admin
cookie gets 200 and the request passes. Otherwise a browser request (`Accept: text/html`) gets a 302 to
`${SCANTOR_PUBLIC_URL}/api/tools/session?target=<tool>`, which issues a fresh cookie for a signed-in admin
and redirects back; every other request gets 401. Traefik returns these responses to the client
unchanged. The tools still ask for their own credentials (RabbitMQ admin, mongo-express basic auth,
RustFS keys). The better-auth session cookie stays host-only on `${SCANTOR_DOMAIN}`, so it never reaches
the tool, S3, registry or editor subdomains. Without Traefik (`SCANTOR_DOMAIN` empty), `createToolsSession`
answers 404, the UI shows the admin bind address instead, and the tools rely on their own credentials plus
`SCANTOR_ADMIN_BIND_ADDRESS` ([api](api.md) §4.1).

### 7.6 DNS provider credentials

Traefik's ACME client (lego) reads provider credentials from its environment, and Traefik receives
`.env` through `env_file`. For Cloudflare, set `CF_DNS_API_TOKEN`. For another provider, set
`SCANTOR_ACME_DNS_PROVIDER` to its lego name and add that provider's lego variables to `.env`.
`.env.example` explains how to create the token and where the per-provider variable list is.

### 7.7 URL checklist with Traefik

With `COMPOSE_PROFILES=traefik` and `SCANTOR_DOMAIN=scantor.example.com`, set these variables. The
orchestrator logs a warning at boot when a URL host does not match its fixed Traefik host (§7.3).

| Variable | Value |
|---|---|
| `SCANTOR_PUBLIC_URL` | `https://scantor.example.com` (with `SCANTOR_DASHBOARD_SUBDOMAIN=dash`: `https://dash.scantor.example.com`; with a published HTTPS port other than 443, every URL below carries it, for example `https://scantor.example.com:10443`) |
| `SCANTOR_EDITOR_URL` | `https://editor.scantor.example.com` |
| `SCANTOR_S3_PUBLIC_URL` | `https://s3.scantor.example.com` |
| `SCANTOR_AMQP_PUBLIC_URL` | `amqps://amqp.scantor.example.com:443` |
| `SCANTOR_REGISTRY_PUBLIC_HOST` | `registry.scantor.example.com` |
| `SCANTOR_RUSTFS_CONSOLE_URL` | `https://rustfs.scantor.example.com` |
| `SCANTOR_TRAEFIK_CERT_RESOLVER` | `acme` |
| `SCANTOR_TRUST_PROXY` | `true` (`X-Forwarded-For` counts only on connections from `SCANTOR_TRUSTED_PROXIES`, which names the `traefik` service; direct and `scantor-sandbox` peers keep their own address, [auth](auth.md) §4.3) |
| `SCANTOR_BIND_ADDRESS` | `127.0.0.1` (keep: only Traefik is public) |
| `SCANTOR_DISCLAIMER_URL` | `https://disclaimer.scantor.example.com` (optional: the disclaimer page, §10.3) |

DNS needs records for `scantor.example.com` and `*.scantor.example.com` pointing at the master. For S3,
disable CDN proxying ("grey cloud" on Cloudflare), because proxies that re-chunk bodies break large
uploads.

A Cloudflare Tunnel changes none of these values: `SCANTOR_TUNNEL_URL` is a second origin on a host of its own
(§10.2), and `SCANTOR_TRUST_PROXY` and `SCANTOR_TRUSTED_PROXIES` concern only Traefik, because the orchestrator
trusts cloudflared's `X-Forwarded-For` whenever the tunnel URL or the disclaimer URL is set.

## 8. Secrets and configuration

### 8.1 Derived keys

Everything internal derives from `SCANTOR_SECRET` with
`HKDF-SHA256(ikm = SCANTOR_SECRET, salt = "scantor-v1", info = <label>, L = 32)`
([architecture](architecture.md) §9). Labels: `better-auth`, `registry-signing`, `registry-push`,
`worker-token`, `script-run-token`, `export-link` (export link tokens and file seals, so rotating `SCANTOR_SECRET`
invalidates every export link), `amqp`, `credentials`, `config-secrets`, `tools-cookie`, `editor-cookie`,
`builtin-node`, `mongo-query`, and `registry-http` (this document: `REGISTRY_HTTP_SECRET`, written hex-encoded to
`scantor-registry-auth/http-secret`).

Secrets that third-party images consume directly cannot be derived, so they live in `.env`:

| Variable | Consumer | When it takes effect |
|---|---|---|
| `SCANTOR_SECRET` | orchestrator, built-in node | every start (changing it is a disaster-recovery operation, §14.4) |
| `SCANTOR_MONGO_PASSWORD` | mongo (root), orchestrator, mongo-express (connects with it only when `SCANTOR_MONGO_EXPRESS_READONLY=false`) | **first init only** (§14.3) |
| `SCANTOR_RABBITMQ_PASSWORD` | rabbitmq (admin), orchestrator | **first boot only** (§14.3) |
| `SCANTOR_S3_SECRET_KEY` (+ `SCANTOR_S3_ACCESS_KEY`) | rustfs (root), orchestrator | every start of both |
| `SCANTOR_MONGO_EXPRESS_PASSWORD`, `SCANTOR_MONGO_EXPRESS_SECRET` | mongo-express | every start |
| `SCANTOR_MONGO_ANALYTICS_PASSWORD` | orchestrator (ensures the user while `SCANTOR_EXPOSE_MONGO=true` or `SCANTOR_MONGO_EXPRESS_READONLY=true`), mongo-express | every orchestrator start |
| `SCANTOR_ADMIN_PASSWORD` (optional, may be empty) | orchestrator (first admin when no user exists) | first boot only |
| `CF_DNS_API_TOKEN` (optional) | traefik | every start |
| `SCANTOR_CLOUDFLARE_TUNNEL_TOKEN` (optional, may be empty) | cloudflared (§4.10); whoever holds it can run the tunnel's connector and receive its traffic | every start |

Every secret's default in `.env.example` ends in `-insecure-dev`, except the optional empty ones.

### 8.2 Startup guard

The startup guard is [security](security.md) CFG-2 (boot step 1, [architecture](architecture.md) §4.1).
At boot the orchestrator exits with code 1 and logs the offending variable names (never the values) when
**both** of these hold, unless `SCANTOR_ALLOW_INSECURE_DEFAULTS=true`:

1. the deployment is **public**: the host of `SCANTOR_PUBLIC_URL` or of `SCANTOR_EDITOR_URL` is not
   loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`), **or** `COMPOSE_PROFILES` contains
   `traefik` or `cloudflare-tunnel`, **or** `SCANTOR_TUNNEL_URL` is set, **or** `SCANTOR_DISCLAIMER_URL` is set
   with a host that is not loopback, **or** `SCANTOR_BIND_ADDRESS` or `SCANTOR_ADMIN_BIND_ADDRESS` is not a
   loopback address;
2. there are offenders: **any** environment value ending in `-insecure-dev` (the orchestrator receives the
   whole `.env` through `env_file`, so this covers the infrastructure secrets it does not use itself), a
   core secret (`SCANTOR_SECRET`, `SCANTOR_MONGO_PASSWORD`, `SCANTOR_RABBITMQ_PASSWORD`,
   `SCANTOR_S3_SECRET_KEY`, `SCANTOR_MONGO_EXPRESS_PASSWORD`, `SCANTOR_MONGO_EXPRESS_SECRET`, plus
   `SCANTOR_MONGO_ANALYTICS_PASSWORD` while the analytics user exists, §4.3) shorter than 16 characters, or a
   non-empty `SCANTOR_ADMIN_PASSWORD` shorter than 16 characters.

With `SCANTOR_ALLOW_INSECURE_DEFAULTS=true` it warns once per name and continues. It always exits with
code 1 when `SCANTOR_EDITOR_URL` has the same origin as `SCANTOR_PUBLIC_URL` ([editor](editor.md)), when
`SCANTOR_TUNNEL_URL` breaks one of its rules (§10.2) or `SCANTOR_DISCLAIMER_URL` one of its rules (§10.3), and when
`COMPOSE_PROFILES` contains `cloudflare-tunnel` while both `SCANTOR_TUNNEL_URL` and `SCANTOR_DISCLAIMER_URL` are
empty; a tunnel URL without that profile only logs a warning, and so does a disclaimer URL with the `traefik` profile
but `SCANTOR_TRUST_PROXY=false` (§10.3). The orchestrator knows
the profiles only from `COMPOSE_PROFILES`, which it gets from `.env` (`env_file`) and from the shell
(`COMPOSE_PROFILES=${COMPOSE_PROFILES}`, §4.1): set the `traefik` and `cloudflare-tunnel` profiles there. A profile
given with `docker compose --profile` starts its services without the orchestrator knowing, so it bypasses both this
guard's public mode and the tunnel URL check. This is a summary: the algorithm in [security](security.md) §6.11
CFG-2 is authoritative.

### 8.3 `just init`

`just init` creates or completes `.env` from `.env.example`. It runs in a throwaway Alpine container, as
every recipe does, writes the file as the invoking user (a new `.env` gets mode 0600) and never prints
secret values:

```
1. If .env does not exist: copy .env.example to .env (comments included).
2. For every KEY in .env.example that is absent from .env: append its comment block and KEY=VALUE line.
3. For every KEY written in steps 1–2 whose value ends with "-insecure-dev":
   replace the value with 48 random hex characters (24 bytes from /dev/urandom).
4. Never change a KEY that already existed in .env, because database root passwords only apply at
   first init and changing them in .env would lock the orchestrator out.
5. Print the names of the added and generated keys.
```

Every recipe that starts a stack (`just up`, `just prod-up`, `just test`) runs `just init` first, so
`.env` is always complete after an update. Operators without `just` can do the same by hand:
`cp .env.example .env` and replace each `*-insecure-dev` value with `openssl rand -hex 24`.

### 8.4 First admin

When no user exists, the orchestrator either creates the admin from `SCANTOR_ADMIN_EMAIL` /
`SCANTOR_ADMIN_PASSWORD`, or logs a one-time setup URL
(`docker compose logs orchestrator | grep /setup`). The token changes on every
restart ([auth](auth.md)).

## 9. Resource guards

| Guard | Variable(s) | Effect |
|---|---|---|
| RabbitMQ memory alarm | `SCANTOR_RABBITMQ_MEMORY_WATERMARK` (absolute) | publishers blocked above it; condition `brokerAlarm`; new scans 503 |
| RabbitMQ container memory | `SCANTOR_RABBITMQ_MEMORY_LIMIT` | hard cap (must exceed the watermark by about 30 %) |
| RabbitMQ disk alarm | `SCANTOR_RABBITMQ_DISK_FREE_LIMIT` | publishers blocked when free disk falls below (RabbitMQ's own default of 50 MB is far too low) |
| RabbitMQ message size | fixed 4 MiB (`max_message_size`) | oversized publishes rejected |
| MongoDB cache | `SCANTOR_MONGO_CACHE_GB` | WiredTiger cache (it otherwise sizes itself from host RAM) |
| MongoDB / orchestrator memory | `SCANTOR_MONGO_MEMORY_LIMIT`, `SCANTOR_ORCHESTRATOR_MEMORY_LIMIT` | hard caps |
| workers on the master | `SCANTOR_BUILTIN_NODE_MAX_WORKERS` | at most N workers share the master with the infrastructure |
| builds | `SCANTOR_BUILD_CONCURRENCY`, `SCANTOR_BUILD_TIMEOUT`, `SCANTOR_MAX_IMAGE_BYTES`, `SCANTOR_BUILD_CACHE_MAX_BYTES` | [tasks](tasks.md); bundle jobs share the build slots, one per space (a user's personal space or a group, [tasks](tasks.md) §9.11) |
| bundles | `SCANTOR_BUNDLE_RETENTION_DAYS` | archives in RustFS under `bundles/` (one per revision, the whole task image gzip-compressed) expire by the TTL index and the `bundles/` lifecycle rule ([data model](data-model.md) §4.21, §9); they do not count toward `SCANTOR_USER_STORAGE_QUOTA_BYTES` |
| parquet exports | `SCANTOR_EXPORT_PARQUET_WRITERS`, `SCANTOR_EXPORT_PARQUET_WRITER_MEMORY`, `SCANTOR_EXPORT_PARQUET_MAX_PER_SCAN`, `SCANTOR_EXPORT_PARQUET_PART_ROWS`, `SCANTOR_EXPORT_PARQUET_PART_FILES`, `SCANTOR_EXPORT_RETENTION_DAYS` | export writer subprocesses per orchestrator process (each with `GOMEMLIMIT` = the writer memory and two threads, one hour per part, reading the analyses included; export jobs per process are the writers + 4), parquet exports per scan, and the part bounds that cap the orchestrator's list buffers and wget's in-memory lists; tables and download lists live in RustFS under `exports/` until the retention (the scan's files are linked, not copied) and do not count toward `SCANTOR_USER_STORAGE_QUOTA_BYTES` ([data model](data-model.md) §8, [architecture](architecture.md) §11.12) |
| test runs | `SCANTOR_TEST_RUN_CONCURRENCY`, `SCANTOR_TEST_RUN_TIMEOUT` | [tasks](tasks.md) |
| script runs | `SCANTOR_SCRIPT_RUN_CONCURRENCY`, `SCANTOR_SCRIPT_RUN_CONCURRENCY_PER_USER`, `SCANTOR_SCRIPT_RUN_TIMEOUT`, `SCANTOR_SCRIPT_RUN_MAX_CPUS`, `SCANTOR_SCRIPT_RUN_MAX_MEMORY`, `SCANTOR_SCRIPT_RUN_MAX_LOG_BYTES`, `SCANTOR_SCRIPT_RUN_MAX_OUTPUTS`, `SCANTOR_SCRIPT_RUN_MAX_OUTPUT_BYTES`, `SCANTOR_SCRIPT_RUN_RETENTION_DAYS` | [scripts](scripts.md) §13; `SCANTOR_SCRIPT_RUN_CONCURRENCY_PER_USER` caps the runs of one space (a user's personal space or a group), whoever started them |
| editors | `SCANTOR_EDITOR_MAX_RUNNING`, `SCANTOR_EDITOR_MEMORY_LIMIT`, `SCANTOR_EDITOR_CPUS`, `SCANTOR_EDITOR_PIDS_LIMIT`, `SCANTOR_EDITOR_IDLE_TIMEOUT` | [editor](editor.md) |
| workspace helpers | `SCANTOR_HELPER_CONCURRENCY`, `SCANTOR_HELPER_CONCURRENCY_PER_USER`, `SCANTOR_HELPER_MEMORY_LIMIT`, `SCANTOR_HELPER_PIDS_LIMIT`, `SCANTOR_HELPER_TIMEOUT`, `SCANTOR_WORKSPACE_MAX_BYTES` | [editor](editor.md) §9; the per-user cap counts the helpers of one acting user across their personal and group workspaces, and the size cap applies to each workspace (every group workspace has its own) |
| placement on full disks | `SCANTOR_NODE_MIN_FREE_DISK` | no new workers on a node below it; emergency image GC on the node |
| node metrics history | `SCANTOR_NODE_METRICS_RETENTION`, `SCANTOR_NODE_LIVE_STATUS_INTERVAL` | one MongoDB document per node and new node metrics sample, expired by a TTL index after the retention (0 keeps none, [data model](data-model.md) §4.25); while an admin watches node metrics, every node reports at the live interval, so statuses and samples come more often for that minute ([nodes](nodes.md) §7.2) |
| node resolver memory and threads | `SCANTOR_NODE_DNS_CACHE_SIZE` | the resolver container's memory limit is 2 × the cache + 768 MiB (with `GOMEMLIMIT` at 80 % of it): one cache size for the answer cache and one for zdns' delegation cache in mode `iterative`, which is sized from it; `PidsLimit 1024`, `GOMAXPROCS` ≤ 16; on the master it comes on top of the infrastructure ([nodes](nodes.md) §6.11.2). The answer cache counts the estimated memory of its answers, not their wire size (a single A answer about 512 bytes), so a size holds fewer answers than its byte count suggests ([nodes](nodes.md) §6.11.7) |
| node resolver lookups | `SCANTOR_NODE_DNS_MAX_LOOKUPS`, `SCANTOR_NODE_DNS_UPSTREAM_QPS`, `SCANTOR_NODE_DNS_AUTHORITATIVE_QPS` | lookups in flight per node (one client address starts at most a quarter of them and waits for at most half), queries per second to each upstream or authoritative server, and 64 queries per lookup; beyond them a query gets SERVFAIL at once instead of piling up. One client address holds at most 32 of the resolver's 1024 client TCP connections ([nodes](nodes.md) §6.11.7) |

Sizing script runs: script-run containers run on the master's Docker daemon, outside placement, so their CPUs and
memory (each run's `resources` + 256 MiB) come on top of the built-in node's workers and the infrastructure. The
concurrency variables count per orchestrator process (`SCANTOR_SCRIPT_RUN_CONCURRENCY` slots of the `scriptRun`
job kind), so the worst case is `SCANTOR_SCRIPT_RUN_CONCURRENCY × SCANTOR_SCRIPT_RUN_MAX_CPUS` CPUs and the matching
memory. Script containers have no disk quota: a run can fill the master disk through its writable layer within
`SCANTOR_SCRIPT_RUN_TIMEOUT` ([security](security.md) R19), and its `local` log driver keeps up to 250 MiB per
container until the run ends. Script images (`scripts/<scriptId>:<packSha256>`) stay on the master until
`SCANTOR_DRAFT_IMAGE_RETENTION`; finished runs, their S3 sources and outputs and their log chunks are deleted
after `SCANTOR_SCRIPT_RUN_RETENTION_DAYS` (0 keeps them forever).
| workers and storage per space | `maxWorkers` of the user for a personal space and of the group for a group space (both default to `SCANTOR_USER_MAX_WORKERS` when created), `SCANTOR_USER_STORAGE_QUOTA_BYTES` (measured per space: each user's personal space and each group space has the whole quota) | [nodes](nodes.md) §12.8, [api](api.md) |
| service logs | `x-logging` (local driver, 20 MiB × 5 per service) | bounded |
| worker logs | `SCANTOR_NODE_WORKER_LOG_MAX_SIZE` × `SCANTOR_NODE_WORKER_LOG_MAX_FILES` | bounded per worker |

Sizing parquet exports: each active export writer needs up to `SCANTOR_EXPORT_PARQUET_WRITER_MEMORY` (a soft limit:
row groups are bounded by input bytes) plus, in the orchestrator, about 50 MiB (a MongoDB batch and two upload
buffers) and the part's download lists (about 1 KiB per listed file, `SCANTOR_EXPORT_PARQUET_PART_FILES` at most
200 000), all inside the orchestrator container. Keep
`SCANTOR_EXPORT_PARQUET_WRITERS × (SCANTOR_EXPORT_PARQUET_WRITER_MEMORY + about 50 MiB + about 1 KiB × SCANTOR_EXPORT_PARQUET_PART_FILES)`
plus the orchestrator's normal use below `SCANTOR_ORCHESTRATOR_MEMORY_LIMIT`; a writer killed by the limit fails its
part, which is retried, and the export's last error names the variable. A part has one hour, reading the analyses
included, and stops reading after half of it at the end of a seq range; the `export` job kind runs
`SCANTOR_EXPORT_PARQUET_WRITERS` + 4 jobs per process, so JSONL and CSV exports keep 4 while every writer is busy. The JSON encoding of the rows runs on the orchestrator's event loop, as for
JSONL exports, so raise `SCANTOR_EXPORT_PARQUET_WRITERS` with care: more writers finish more exports at once but load
the process that also serves the API.

Size the master for MongoDB cache + RabbitMQ watermark + orchestrator + builds + 2 workers + editors.
16 GB RAM and 4 vCPUs are a reasonable minimum for small teams. Keep at least 50 GB free disk for images,
the build cache and RustFS.

## 10. Production setup

Requirements: a Linux host (amd64 or arm64), Docker Engine ≥ 29, the Compose plugin ≥ 2.33 (the orchestrator's `gw_priority`, §4.1), DNS records
for `<domain>` and `*.<domain>` (Traefik mode), and a DNS provider token for ACME.

```sh
git clone https://github.com/lonetis/scantor.git && cd scantor   # or download a release archive
just init                                                        # creates .env with random secrets
$EDITOR .env      # COMPOSE_PROFILES=traefik, SCANTOR_DOMAIN, URL checklist §7.7, SCANTOR_TRAEFIK_CERT_RESOLVER=acme,
                  # CF_DNS_API_TOKEN, SCANTOR_IMAGE_TAG=<version>, optional SCANTOR_ADMIN_EMAIL/PASSWORD
docker compose pull
docker compose up -d
docker compose logs orchestrator | grep /setup     # unless SCANTOR_ADMIN_* was set
curl -fsS https://<domain>/api/health
```

Then log in, add remote nodes (§11), and create users. `just prod-up` wraps `init`, `pull` and `up -d`.
Behind Traefik, also set `COMPOSE_FILE=docker-compose.prod.yml`, so the direct ports of §6.4 stay closed.
A rootless Docker host needs a few more settings (§10.1). To serve the dashboard, the API and the MCP server
also at a second origin through a Cloudflare Tunnel, for example for a master behind a firewall or for
web-hosted MCP clients such as claude.ai, follow §10.2.

**Updating**:

```sh
git pull                                   # compose file and .env.example changes, if any
just init                                  # appends new variables to .env (COMPOSE_FILE too), never changes existing ones
# set SCANTOR_IMAGE_TAG=<new version> in .env when pinning
docker compose pull
docker compose up -d
```

- Data model migrations run at orchestrator boot under the `migrations` lock
  ([data model](data-model.md) §1). Some have no way back: schema version 2 (`spaces`, introduced with groups) gives
  every document its space and replaces the per-user unique indexes with per-space ones, so after it neither a
  rollback nor a component of an older build may run against the database (an older build writes documents
  without space fields, which nothing backfills).
- Running workers keep running. The built-in node daemon restarts and adopts them, while their injected
  runtime stays the old one until they are recreated. The orchestrator restart marks no node offline:
  after its start, offline detection waits until every daemon had the time to report again
  ([nodes](nodes.md) §7.4).
- Update the master first, then remote nodes. The orchestrator accepts daemons and runtimes of its own
  and the previous minor version (426 otherwise), so skipping a minor version requires updating nodes
  promptly.
- Rollback: set `SCANTOR_IMAGE_TAG` to the previous version and `up -d`. That works only when no
  migration of the newer version has run, so take a backup (§12) before minor or major updates.
- Infrastructure images are pinned in the compose file. They change only with a scantor release, which
  mentions such changes (RabbitMQ and MongoDB upgrades are one-way).

### 10.1 Rootless Docker

A master on a rootless Docker daemon (one user's daemon, no root access) needs only `.env` settings and a
one-time host setup; no compose override. On top of the Traefik settings of §7.7:

```env
SCANTOR_DOCKER_SOCKET=/run/user/<uid>/docker.sock   # the daemon socket (docker context inspect shows it)
SCANTOR_ALLOW_UNISOLATED_NETWORKS=true              # only without br_netfilter (below)
COMPOSE_FILE=docker-compose.prod.yml                # only Traefik and the registry's loopback port are published
SCANTOR_HTTP_PORT=10080                             # ports of at least 1024 (below); every public URL then
SCANTOR_HTTPS_PORT=10443                            #   carries :10443, for example https://dash.<domain>:10443
SCANTOR_DASHBOARD_SUBDOMAIN=dash                    # optional (§7.3)
LEGO_DISABLE_CNAME_SUPPORT=true                     # only for a DNS zone with a wildcard CNAME (.env.example)
```

The `docker` CLI on the host must reach the same daemon: `export DOCKER_HOST=unix:///run/user/<uid>/docker.sock`
(or a Docker context) before every `docker compose …` command, also in `.bashrc` or a cron job. What `.env` cannot
configure:

| Topic | What to do once, and why |
|---|---|
| daemon lifetime | `loginctl enable-linger <user>` (root) and `systemctl --user enable --now docker`, so the daemon runs without a login session and starts at boot |
| ports below 1024 | rootless Docker cannot bind them unless root lowers `net.ipv4.ip_unprivileged_port_start`; use ports of at least 1024 instead |
| network isolation | rootless Docker can disable traffic between containers only when root has loaded `br_netfilter` (`modprobe br_netfilter`, persisted in `/etc/modules-load.d/`). Without it the orchestrator refuses `scantor-egress` until `SCANTOR_ALLOW_UNISOLATED_NETWORKS=true` accepts plain networks, and test runs and git helpers of different users can then reach each other ([nodes](nodes.md) §6.8, [security](security.md) R21) |
| client addresses | the default port driver (`builtin`) of RootlessKit makes every connection come from one internal address, so all users share the per-IP authentication rate limits and logs show no client IP, and every visitor of the disclaimer page shares one submission limit. The `slirp4netns` port driver (or the `pasta` network driver) keeps source addresses: `DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER=slirp4netns` in the environment of the user's `docker.service`; or serve the disclaimer page through the tunnel, which carries the client address in `X-Forwarded-For` (§10.3) |
| egress deny list | the netpol helper finds no `DOCKER-USER` chain in the daemon's network namespace, so `egressDenyApplied` stays `false` ([nodes](nodes.md) §9.2); block the cloud metadata ranges in the host's firewall |
| opt-out table | with `--detach-netns` the netpol helper does not see the worker bridges either, so the built-in node reports `info.optOut` `failed` with `bridgeNotFound` while an address is opted out ([nodes](nodes.md) §9.4): `DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false` (as for the node resolver below) fixes it. Until then, with `SCANTOR_OPT_OUT_ENFORCEMENT=strict`, placement skips the node and test runs fail after their wait; `bestEffort` keeps scanning without the table (§10.3) |
| node metrics | the stats API reports a worker's usage only for the cgroup v2 controllers delegated to the user: systemd delegates only `memory` and `pids` by default, so the workers' CPU usage stays absent until a drop-in for `user@.service` sets `Delegate=cpu cpuset io memory pids` (and with cgroup v1 there is none at all). The metrics helper shares the namespace host-network containers get: with `--detach-netns` the host's own interfaces (all of the host's traffic), with `DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false` RootlessKit's namespace, whose interface carries the traffic of this engine's containers only ([nodes](nodes.md) §6.13.4) |
| node resolver | current `dockerd-rootless.sh` starts RootlessKit with `--detach-netns`: host-network containers then join dockerd's own namespace, which does not hold the worker bridges, so the built-in node's resolver cannot bind the `scantor-sandbox` gateway (`failed`, `bindUnavailable`) and workers keep Docker's DNS. To use the resolver, set `DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false` in the environment of the user's `docker.service` (as for the port driver above) and restart it; host-network containers then share RootlessKit's namespace with the bridges. Otherwise set `SCANTOR_NODE_DNS_MODE=disabled` to skip it ([nodes](nodes.md) §6.11.1) |
| data on NFS | the network filesystem refuses `chown` from rootless containers: `data-init` (§4.9) makes the MongoDB, RabbitMQ and RustFS directories world-writable, and the `prepare` helper does the same for the roots of workspaces and editor homes, whose user and group directories then get mode 0755 ([editor](editor.md) §9.4). Keep every such directory below a parent that only the deploying user can enter (`chmod 700`), or keep the data in named volumes, which live in the user's Docker data root (`~/.local/share/docker`). MongoDB and RabbitMQ are not meant for network filesystems anyway (§5.1). |

### 10.2 Cloudflare Tunnel

The optional Cloudflare Tunnel serves the dashboard, the REST API and the MCP server at a second https origin,
the tunnel URL `SCANTOR_TUNNEL_URL`, and, with a second route, the disclaimer page (§10.3). The service `cloudflared`
(§4.10) connects outbound to Cloudflare, so the master needs no open port, and forwards every request of the tunnel
URL to `orchestrator:3000`, the only service it shares a network with (`scantor-tunnel`, §5). It needs outbound TCP and UDP port 7844 to Cloudflare's tunnel edge
(`region1.v2.argotunnel.com` and `region2.v2.argotunnel.com`; UDP for QUIC, TCP for the http2 fallback) and DNS for
those names, including the SRV lookup of `_v2-origintunneld._tcp.argotunnel.com`; port 443 is not enough, and
cloudflared uses no HTTP proxy for these connections, so an egress firewall that allows only HTTPS keeps the tunnel
down. `SCANTOR_PUBLIC_URL` stays the canonical origin: the editor, S3, the registry, AMQP, the admin tools, nodes, the
setup link and notification links stay on it, unchanged. The tunnel works with and without Traefik.

1. In the Cloudflare dashboard, create a remotely managed tunnel (Networking → Tunnels → Create a tunnel, environment
   Docker) and copy the token from the shown `cloudflared … run --token <token>` command; do not run the command.
   For an existing tunnel, "Add a replica" shows it again.
2. Give the tunnel a published application route: the tunnel URL's host (a hostname in one of the account's zones,
   no path) to the service URL `http://orchestrator:3000`. Never route it to `traefik` or to https, and set no
   "HTTP Host Header" override: the orchestrator checks the `Host` of every tunnel request. The only other route is
   the optional one of the disclaimer page (its host to `http://orchestrator:3002`, §10.3); add no private-network
   (CIDR or WARP) route: scantor cannot see the tunnel's routes, which live in the Cloudflare account, and only the
   network `scantor-tunnel` keeps a stray one from reaching more than the orchestrator, whose listeners refuse foreign
   hosts with 421. Whoever can edit
   the tunnel in the account can publish what cloudflared reaches, so keep those rights as narrow as the token.
3. Set in `.env` (`COMPOSE_PROFILES` belongs there, or exported in the shell, never `--profile`: the orchestrator
   checks the profile against the tunnel URL only through that variable, §8.2):

   ```env
   COMPOSE_PROFILES=traefik,cloudflare-tunnel                 # or cloudflare-tunnel alone
   SCANTOR_TUNNEL_URL=https://scantor.example.org             # the route's host, https, no path
   SCANTOR_CLOUDFLARE_TUNNEL_TOKEN=<token>
   SCANTOR_MCP_ALLOWED_REDIRECT_ORIGINS=https://claude.ai     # only for web-hosted MCP clients such as claude.ai
   ```

4. `docker compose up -d` recreates the orchestrator with the new variables and starts cloudflared. Check
   `docker compose ps cloudflared` (healthy once the tunnel is connected) and
   `curl -fsS https://scantor.example.org/api/health`.

Rules the orchestrator enforces at boot (a violation aborts the start, §8.2): the tunnel URL is an https origin
without a path; its host (port included) differs from those of `SCANTOR_PUBLIC_URL` and `SCANTOR_EDITOR_URL` and,
with `SCANTOR_DOMAIN` set, from every fixed Traefik host (§7.3); its host is a DNS name, neither `localhost` nor an
IP literal (`*.localhost` names are allowed, as in the test stack). The tunnel makes the deployment public for the
startup guard. A tunnel URL without `cloudflare-tunnel` in `COMPOSE_PROFILES` only logs a warning, because a
cloudflared started another way (for example with `docker compose --profile cloudflare-tunnel up`) still serves it;
until a cloudflared runs on `scantor-tunnel`, every request with the tunnel host answers 421. With a tunnel URL set,
every request that carries its host and does not come from cloudflared, or comes from cloudflared with another host,
gets 421 ([auth](auth.md) §4.5).

| Through the tunnel URL | Only at the public URL or on the internal network |
|---|---|
| the web UI, sign-in with a password or a passkey, the REST API, the CLI (`SCANTOR_URL=<tunnel URL>`), the MCP server with OAuth or API keys, uploads (`/api/uploads`, task and script folders), inline file reads (`read_analysis_file`, the file viewers), workspace downloads, creating exports and bundles, fetching and revoking the export links of parquet exports (the "Download links" dialog, `scantor exports links`; the links name the public URL), the test-run stream, `scantor dev run --remote` (without its file downloads) | the browser editor; downloads through presigned S3 URLs (files of analyses and test runs, exports, revision sources, bundles, script-run sources and outputs; the UI disables these buttons, and `scantor dev run --remote` skips the test run's files with a warning that names the public URL); the export links themselves (`/dl/*`, used by wget, aria2c and `scantor exports download`), which need the public URL and the S3 public URL their redirects lead to; the admin tools; `docker push`/`pull` against the registry; the APIs of nodes, workers and script-run containers. `/api/editor/*`, `/api/tools/*`, `/api/registry/*`, `/api/node/*`, `/api/runtime/*`, `/api/script-runtime/*` and `/dl/*` answer 404 `notFound` through the tunnel. |

- **Sessions and passkeys** are per origin. The session cookie is host-only, so browsers keep the sessions apart
  and users sign in separately on the tunnel URL (the server itself accepts a session on either origin when a
  client presents it, [auth](auth.md) §2.6). The tunnel origin's passkey relying-party ID is
  `SCANTOR_PASSKEY_RP_ID` when that is the tunnel host or a registrable suffix of it, otherwise the tunnel host
  itself; a passkey works only on the origins of its ID. With different domains, users sign in with a password on
  the tunnel URL and add a passkey there.
- **OAuth and MCP**: the tunnel origin is an OAuth issuer of its own (`<tunnel URL>/api/auth`, resource
  `<tunnel URL>/mcp`); a token issued on one origin is rejected on the other. The tunnel URL is https, so MCP
  OAuth works there even when the public URL is plain http. claude.ai redirects to `https://claude.ai/…` after
  the consent, which is allowed only when `SCANTOR_MCP_ALLOWED_REDIRECT_ORIGINS` lists `https://claude.ai`
  ([mcp](mcp.md) §3.4).
- **Client addresses**: the orchestrator trusts cloudflared's `X-Forwarded-For` (its rightmost entry, the
  address Cloudflare's edge saw) whenever the tunnel URL or the disclaimer URL is set, independently of
  `SCANTOR_TRUST_PROXY`; the per-IP rate limits and the logs use it.
- **Certificates**: Cloudflare terminates TLS at its edge with its own certificate; the master needs none for the
  tunnel. The Free plan's Universal SSL covers the zone and one level of subdomains (`scantor.example.org`, not
  `scantor.lab.example.org`); a deeper host needs Advanced Certificate Manager.
- **Cloudflare limits**: Cloudflare answers 524 when the origin sends no HTTP response within its Proxy Read
  Timeout (125 s by default; only Enterprise zones can change it, see Cloudflare's
  [connection limits](https://developers.cloudflare.com/fundamentals/reference/connection-limits/)). A response that
  has started, such as the test-run stream, is not cut. A `wait` sends nothing until it ends, so the orchestrator
  clamps it to 90 s through the tunnel, a margin below that timeout, and reports the bound in
  `limits.waitMaxSeconds`. Request bodies above 100 MB (Free and Pro plans) get Cloudflare's own 413 before they
  reach the master; upload larger files through the public URL.
- **Bot Fight Mode** challenges the CLI, MCP clients and claude.ai with a page they cannot pass. It is a zone-wide
  switch that no WAF custom rule or Page Rule can skip, on any plan, so keep it off for the zone. On Pro and above,
  use Super Bot Fight Mode instead, with a custom rule that skips it for the tunnel host (Cloudflare advises keeping
  "Definitely automated" on Allow with a tunnel). The same holds for "Under Attack" mode and other challenges.
- **Cloudflare Access** in front of the tunnel host adds an identity check at the edge, which suits browsers but
  stops the CLI and MCP clients unless they are exempted; scantor does not verify Access tokens itself (§18).
- **Nodes never use the tunnel URL**: remote nodes and their workers keep the public endpoints of §11.
- **A leaked token**: rotating it in Cloudflare stops only new connections, so also delete the tunnel's existing
  connections before setting the new token; the procedure is [security](security.md) §10.

### 10.3 Disclaimer page and opt-outs

The disclaimer page tells the operators of scanned hosts who scans them, and its opt-out form takes their opt-out
requests; approved opt-outs are enforced by every node ([architecture](architecture.md) §11.11, the
[responsible scanning guide](guide/responsible-scanning.md)). The opt-out list is enforced whether or not the page
exists; the page itself is opt-in. Checklist:

1. **Choose the host name.** It must differ from every other host name of the master: the public, editor and tunnel
   URLs and the S3, AMQP and registry public endpoints (ports do not count, because the dashboard listener answers
   421 for the disclaimer host name on every port; the startup checks, both listeners and the 421 rule compare host
   names lowercase, without brackets and without one trailing dot, so `disclaimer.example.org.` is
   `disclaimer.example.org`). With Traefik it is `disclaimer.<SCANTOR_DOMAIN>`, a fixed
   subdomain like `editor.`; through the tunnel any host of the account's zones. In development use
   `http://disclaimer.localhost:3002`, never `localhost`, whose host name is the dashboard's.
2. **Route it** (one or more of):
   - **Traefik**: the router `scantor-disclaimer` (`Host(disclaimer.${SCANTOR_DOMAIN})` → `orchestrator:3002`, §7.3)
     exists in the compose files; the wildcard record and certificate cover it. Set `SCANTOR_TRUST_PROXY=true` (as
     for the dashboard, §7.7), or every visitor has Traefik's address and the submission limits apply to all of them
     together; the orchestrator warns at boot when it is false.
   - **Cloudflare Tunnel**: a second published application route in the same tunnel: the disclaimer host to
     `http://orchestrator:3002`, never `:3000` (the dashboard listener answers 421 for it) and never Traefik. The
     tunnel may serve the page alone: with `COMPOSE_PROFILES` containing `cloudflare-tunnel`, `SCANTOR_TUNNEL_URL`
     may stay empty while `SCANTOR_DISCLAIMER_URL` is set; every cloudflared request on `:3000` is then 421
     ([auth](auth.md) §4.5).
   - **Direct port**: `SCANTOR_DISCLAIMER_PORT` of the ports overlay (§6.4) on `SCANTOR_BIND_ADDRESS`. Behind a proxy
     of your own, set `SCANTOR_TRUST_PROXY=true` and add the proxy to `SCANTOR_TRUSTED_PROXIES` (keep `traefik` there
     when Traefik routes the master too; `SCANTOR_TRUSTED_PROXIES` counts only while `SCANTOR_TRUST_PROXY` is true),
     or every visitor has the proxy's address and all share one submission limit; rootless Docker's builtin port
     driver hides client addresses (§10.1).
3. **Set `SCANTOR_DISCLAIMER_URL`** to the page's origin (`https://<host>`, no path) and recreate the orchestrator
   (`docker compose up -d`). The listener on container port 3002 starts only while it is set; a non-loopback URL makes
   the deployment public for the startup guard (§8.2).
4. **Write and enable the page** in the dashboard (Admin → Disclaimer), with `scantor disclaimer set` or through MCP:
   who scans, why, a contact, and `{{optOutForm}}` where the form belongs. Check `curl -fsS https://<host>/` and
   submit a test request (then delete it under Admin → Opt-outs). Task code gets the URL as `SCANTOR_DISCLAIMER_URL`
   from now on; the example tasks put it into their user agent.
5. **Choose the enforcement mode.** `SCANTOR_OPT_OUT_ENFORCEMENT=strict` keeps workers off nodes that do not enforce
   the current list (pending reason `optOutNotApplied`) and lets test runs wait for the built-in node; with nodes
   that cannot apply nftables (rootless Docker with RootlessKit's detached network namespace, a kernel without
   `nf_tables`) either fix them (§10.1, [remote nodes guide](guide/remote-nodes.md)) or set `bestEffort`, which only
   warns. Check `scantor opt-outs blocklist` after the first approved address.
6. **Opt-out refresh sources.** Domains are resolved through the orchestrator's system resolver or
   `SCANTOR_OPT_OUT_DNS_SERVERS`; AS numbers are expanded through the RIPEstat Data API at `SCANTOR_OPT_OUT_ASN_URL`.
   Both are outbound requests of the orchestrator (through `scantor`, never through the opt-out table).
7. **Retention and limits.** Decided requests, with the submitter's contact data and address, are deleted after
   `SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS` (the form says so); `SCANTOR_OPT_OUT_SUBMISSION_LIMIT` bounds the accepted
   requests per client network and hour. Admins get the push notification `optOutRequested` when they subscribe.
8. **Cloudflare settings** for a page served through Cloudflare (tunnel or proxied DNS): exempt the disclaimer host
   from Cloudflare Access (operators of scanned hosts have no account), keep Bot Fight Mode off for the zone (it
   challenges visitors with a page; the form has its own limits), never cache it (the listener answers
   `no-store`, so keep "cache everything" rules off that host), turn Email Address Obfuscation off for that host, and
   optionally add a WAF rate-limiting rule for `POST /opt-out` on that host as an outer layer. Email Address
   Obfuscation (Scrape Shield, on by default for every zone) rewrites each email address in the page into
   "[email protected]" and injects Cloudflare's decoder script, which the page's CSP blocks, so visitors would see no
   contact address. Turn it off with a configuration rule (Rules → Configuration Rules: hostname equals the disclaimer
   host, Email Obfuscation off) or for the whole zone, or wrap each address of the content in `<!--email_off-->` and
   `<!--/email_off-->`. The CSP blocks every other script Cloudflare injects as well (Rocket Loader, automatic Web
   Analytics); the page works without them.

The page uses no scripts and no cookies; its own CSP forbids both, and admin HTML is not sanitized but cannot run
scripts ([security](security.md) §6.26). Images in admin HTML from other hosts tell those hosts the visitors'
addresses; keep images on the page's own host or as `data:` URLs.

## 11. Remote node deployment

The flow, snippets, requirements and lifecycle are in [nodes](nodes.md) §4, §7.5 and §10. In short: an
admin creates the node in the UI and runs the shown `docker run` or compose snippet on a Docker host
that can reach the master over HTTPS. The node needs no inbound ports.

Node-side requirements of the node resolver ([nodes](nodes.md) §6.11):

| Need | Why | If it is missing |
|---|---|---|
| outbound DNS (UDP and TCP port 53) to the upstream servers of `SCANTOR_NODE_DNS_UPSTREAMS` (mode `recursive`), or to any DNS server on the internet (mode `iterative`) | the resolver answers the workers' lookups through them | the resolver is `degraded` and new workers keep Docker's DNS; where the network allows DNS only to the site's resolver, set `SCANTOR_NODE_DNS_UPSTREAMS=host` |
| nothing on `0.0.0.0:53` of the node host (a DNS server such as dnsmasq, unbound or Pi-hole bound to every address) | the resolver binds port 53 of the worker network's gateway | `failed` with `bindInUse`; bind the host's server to its own interfaces (dnsmasq `bind-interfaces`, unbound `interface:`) |
| the host firewall accepts traffic from the worker subnet to the gateway on port 53 | Docker's embedded DNS in each worker forwards to the gateway | `unreachable`; allow it by address: `ufw allow from <subnet> to <gateway> port 53 proto udp`, and the same with `proto tcp` (the daemon log names both; firewalld's `docker` zone already accepts it) |
| rootful Docker, or rootless Docker without `--detach-netns` | the resolver must see the worker bridge | `failed` with `bindUnavailable` (§10.1) |
| a usable host nameserver: the host's `/etc/resolv.conf` (IPv4 link-local servers such as GCE's `169.254.169.254` work; IPv6 link-local and zoned ones do not) or a `dns` setting in Docker's `daemon.json` | the master's host names, the private reverse zones and `SCANTOR_NODE_DNS_LOCAL_DOMAINS` resolve through it | those names go to the upstream or root servers (the resolver logs "no usable host nameservers"), so a master that only internal DNS knows cannot be resolved by the workers, and its names reach those servers |

A node that cannot meet these still resolves names: whenever its resolver is not `ready`, new workers use Docker's
DNS (the host's nameservers), so the resolver is never a single point of failure for them.

The node metrics need nothing more of the node host: the metrics helper binds no port and connects nowhere, and the
daemon sends its samples with the status it sends anyway ([nodes](nodes.md) §6.13).

Master-side prerequisites for remote nodes:

| Need | Traefik mode | Without Traefik (private network only) |
|---|---|---|
| API | `https://<domain>` | `http://<private IP>:${SCANTOR_PORT}` with `SCANTOR_BIND_ADDRESS=0.0.0.0` |
| Registry | `registry.<domain>` | `<private IP>:${SCANTOR_REGISTRY_PORT}` plus `insecure-registries` on each node host |
| AMQP | `amqps://amqp.<domain>:443` | `amqp://<private IP>:${SCANTOR_AMQP_PORT}` |
| S3 | `https://s3.<domain>` | `http://<private IP>:${SCANTOR_S3_PORT}` |

Plaintext is accepted automatically only for loopback, RFC 1918, CGNAT and ULA addresses
([nodes](nodes.md) §11). Anything else needs TLS.

## 12. Backups

| Data | Required | How |
|---|---|---|
| `.env` | **critical**: without `SCANTOR_SECRET`, encrypted git credentials and config secrets cannot be recovered and every derived credential changes | keep an encrypted copy off the host |
| MongoDB (also the disclaimer content, the opt-out list and the opt-out requests, which hold the personal data of their submitters: name, email, message, client address and user agent; decided ones expire after `SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS`, but a backup keeps them as long as the backup lives) | **yes** | `(umask 077; docker exec scantor-mongo sh -c 'exec mongodump --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --oplog --archive --gzip' > mongo-$(date +%F).archive.gz)` (consistent while running; the credentials are the container's own environment, which compose sets from `SCANTOR_MONGO_USER`/`SCANTOR_MONGO_PASSWORD`: the host shell does not have them) |
| RustFS (`scantor-rustfs-data`, or the directory of `SCANTOR_RUSTFS_DATA`, §5.1; includes script-run sources and outputs, and bundles, which can be created again) | **yes** | stop `rustfs`, then `docker run --rm -v scantor-rustfs-data:/data:ro -v "$PWD:/backup" alpine:3.24 tar -czf /backup/rustfs.tgz -C /data .` (with a host directory, mount it instead of the volume) (the justfile's pinned `alpine_image`, [development](development.md) §3), then start it again; or mirror the bucket to external S3 with `rustfs/rc` (`rc mirror`) while it runs |
| registry (`scantor-registry-data`) | **yes**: without it, ready revisions cannot be pulled again and must be republished | volume tar while no build is pushing (stop the orchestrator briefly, or accept a crash-consistent copy) |
| workspaces (`scantor-workspaces`: personal workspaces `<userId>/` and group workspaces `groups/<groupId>/`, including the script folders under `.scripts/`), editor homes (`scantor-editor-home`) | **yes** / optional | volume tar; stop editors first for consistency (`DELETE /api/editor` per user, or stop all editor containers): every member's editor writes into its groups' workspaces |
| RabbitMQ | no | It holds only in-flight messages. After a restore with an empty broker, the reconciler recreates the topology. Analyses that were queued are detected by stall detection and recorded as `lost`. |
| Traefik ACME (`scantor-traefik-acme`) | optional | certificates are reissued automatically (watch the Let's Encrypt rate limits) |

`just backup <dir>` runs the MongoDB dump plus the volume tars in that order, stopping and starting
`rustfs` and `registry` around their tars; it reads `SCANTOR_RUSTFS_DATA` and `SCANTOR_REGISTRY_DATA` from `.env`
and archives the configured volume or directory (§5.1). It creates a missing `<dir>` with mode 0700 and writes every file
with mode 0600, owned by the invoking user: the dump holds live session tokens (better-auth stores them in
clear), password hashes and encrypted credentials, and the tars hold every user's files and exports. Keep
manual copies just as private (`umask 077`). Restore: bring up an empty stack with the **same `.env`**,
stop `orchestrator` and `node`, run `mongorestore --oplogReplay --archive --gzip --drop`, untar the
volumes, start everything. Scans that were running continue from their scheduler checkpoints.

## 13. Observability

### 13.1 Metrics

`GET /api/metrics` (admin principal, typically an admin API key) returns Prometheus text format
(`text/plain; version=0.0.4`). Scrape it with
`Authorization: Bearer sk_scantor_…` every 30 s. Prometheus and Grafana are not part of the stack. This
table is the complete metric catalogue; other documents ([queue](queue.md) §6.11) name metrics from it.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `scantor_build_info` | gauge | `version` | always 1 |
| `scantor_scans` | gauge | `state` | scans by state |
| `scantor_scan_queue_messages` | gauge | `scanId`, `state` (`ready`, `unacked`, `delayed`) | per running scan, from the management API (refreshed every 15 s) |
| `scantor_ingest_messages_total` | counter | `kind` (`result`, `attempt`, `dead`), `outcome` (`applied`, `duplicate`, `dropped`, `rejected`, `failedRecorded`) | ingestor throughput and outcomes ([queue](queue.md) §6.2–§6.6) |
| `scantor_ingest_lag_messages` | gauge | – | ingest lag: ready count of `scantor.results.ingest` |
| `scantor_ingest_flush_seconds` | histogram | – | duration of one ingest batch flush ([queue](queue.md) §6.4) |
| `scantor_ingest_batch_size` | histogram | – | messages per ingest batch ([queue](queue.md) §6.4) |
| `scantor_ingest_whole_batch_failures_total` | counter | – | batches nacked and retried after a transient MongoDB failure ([queue](queue.md) §6.6) |
| `scantor_ingest_write_failed_total` | counter | – | documents that could not be written even by the follow-up write, acked and logged ([queue](queue.md) §6.6) |
| `scantor_dead_letters_total` | counter | `source` (`scan`, `results`), `reason` (the broker's `x-first-death-reason`) | messages handled by the dead-letter consumer ([queue](queue.md) §7) |
| `scantor_breaker_trips_total` | counter | – | scans paused by the failure-rate breaker ([queue](queue.md) §6.10) |
| `scantor_analyses_completed_total` | counter | `status` | terminal analyses written |
| `scantor_workers` | gauge | `state`, `role` | workers by state |
| `scantor_nodes` | gauge | `state` | nodes by state |
| `scantor_node_heartbeat_age_seconds` | gauge | `node` | seconds since the last status |
| `scantor_node_disk_free_bytes`, `scantor_node_workers_capacity` | gauge | `node` | capacity |
| `scantor_node_resolver_ready` | gauge | `node` | 1 while the node resolver is `ready`, else 0 ([nodes](nodes.md) §6.11.5) |
| `scantor_node_resolver_qps` | gauge | `node` | queries per second the node resolver answers, as last reported |
| `scantor_node_resolver_cache_hit_ratio` | gauge | `node` | cache hits / queries of the node resolver since it started |
| `scantor_node_cpu_usage_ratio`, `scantor_node_load1` | gauge | `node` | CPU time in use (0–1) and the one-minute load average of an online node's host, as its daemon last reported them in its node metrics ([nodes](nodes.md) §6.13) |
| `scantor_node_memory_total_bytes`, `scantor_node_memory_available_bytes` | gauge | `node` | memory of an online node's host, as last reported |
| `scantor_node_disk_total_bytes` | gauge | `node` | size of an online node's Docker storage filesystem, as last reported |
| `scantor_node_network_receive_bytes_per_second`, `scantor_node_network_transmit_bytes_per_second` | gauge | `node` | host network rates of an online node, as last reported (absent without its metrics helper) |
| `scantor_node_workers_cpu_cores`, `scantor_node_workers_memory_bytes` | gauge | `node` | CPU cores and memory the worker containers of an online node use, as last reported |
| `scantor_node_opt_out_applied` | gauge | `node` | 1 while an online node enforces the current opt-out list (its `info.optOut` is `applied` with a revision at least the required one, or nothing is required), whatever `SCANTOR_OPT_OUT_ENFORCEMENT` says, else 0 ([nodes](nodes.md) §9.4) |
| `scantor_opt_out_requests` | gauge | `state` (`pending`, `approved`, `rejected`) | opt-out requests by state |
| `scantor_opt_outs` | gauge | `kind` (`ip`, `cidr`, `domain`, `asn`) | opt-outs by kind |
| `scantor_opt_out_submissions_total` | counter | `outcome` (`accepted`, `invalid`, `rateLimited`, `unavailable`, `refused`, `honeypot`, `inactive`) | `POST /opt-out` answers of the disclaimer listener ([api](api.md) §9) |
| `scantor_rabbitmq_alarm` | gauge | `type` (`memory`, `disk`) | 1 while active |
| `scantor_jobs` | gauge | `kind`, `state` | background jobs |
| `scantor_editors` | gauge | `state` | editor containers |
| `scantor_helpers_running` | gauge | – | workspace helpers in flight |
| `scantor_helper_duration_seconds` | histogram | `op`, `outcome` | workspace helper runs |
| `scantor_http_requests_total` | counter | `method`, `route` (route pattern, never the raw path; every export link request is `/dl/*`), `status` | API, MCP, discovery and export link traffic |
| `scantor_http_request_duration_seconds` | histogram | `method`, `route` | API latency |
| `scantor_registry_gc_last_success_timestamp_seconds` | gauge | – | registry GC (§14.1) |

The node metrics families re-export what each node daemon measured about its host and its workers and sent with its
latest status ([nodes](nodes.md) §6.13), for online nodes with a valid report and only for the values the daemon
measured, so an operator's Prometheus and Grafana chart every node without reaching the nodes. Inside scantor the
dashboard shows the same numbers: the node canvas and a node's metrics card read the node metrics history, kept for
`SCANTOR_NODE_METRICS_RETENTION`, and while they are open every node reports at the live interval
`SCANTOR_NODE_LIVE_STATUS_INTERVAL` ([api](api.md) §4.17, [nodes](nodes.md) §7.2).

The registry metrics (`registry:5001/metrics`) are reachable only inside the `scantor` network; a future
monitoring profile scrapes them. RabbitMQ runs without its Prometheus plugin (§4.4); the orchestrator's
`scantor_scan_queue_messages`, `scantor_ingest_lag_messages` and `scantor_rabbitmq_alarm` cover the broker.

### 13.2 Logs

- The orchestrator and the node daemon log JSON lines to stdout (`SCANTOR_LOG_FORMAT=json`; `text` for
  local reading) at `SCANTOR_LOG_LEVEL`. Fields: `time`, `level`, `msg`, `component` (`api`, `ingestor`,
  `reconciler`, `jobs`, `editor`, `helpers`, `node`, …), and correlation ids where they apply
  (`requestId`, `userId`, `scanId`, `workerId`, `nodeId`, `jobId`, `taskId`, `revisionId`). Secrets,
  tokens and config values are never logged.
- Master services log to Docker's `local` driver with rotation (`x-logging`). Read them with
  `docker compose logs -f <service>`.
- Worker logs stay on their node (rotated) and are tailed on demand from the UI ([nodes](nodes.md) §7.3).
  Per-analysis log tails are stored on the analysis ([data model](data-model.md) §4.6).
- The node resolver logs in the node daemon's level and format to Docker's `local` driver (10 MiB × 3 files):
  one line with its stats every 60 s, its start, binds and checks, never a line per query below `debug`. Read it
  with `docker logs scantor-dns-<nodeId>-<hash12>` on the node host ([nodes](nodes.md) §6.11.8).
- The metrics helper logs nothing but its samples, one JSON line every 2 s, to Docker's `local` driver (1 MiB × 2
  files), where the node daemon reads them ([nodes](nodes.md) §6.13.2); `docker logs --tail 1 scantor-metrics-<nodeId>`
  shows the newest. The node daemon logs its problems with the node metrics once per change.
- The orchestrator writes one access line per API, MCP, discovery and export link request. Export link lines
  (`/dl/*`) carry `exportId` and `linkUserId` (the user the link belongs to) once its token verified, show the path
  with the token redacted (`sdl_***`), and are `debug` for successes and 429 answers (a download sends one request per
  file) and `info` for 404, 410 and the other errors; issuing and revoking links logs `export links issued` and
  `export links revoked` with the export, the scan and the user, never the link ([api](api.md) §9).
- Traefik's access log (`SCANTOR_TRAEFIK_ACCESS_LOG`) records request paths as they are, so with it on it holds the
  export link tokens of every `/dl` request through Traefik: keep it off, or as private as `.env`
  ([security](security.md) R42).
- `/api/health` (public) reports the component status for load balancers and uptime checks.

## 14. Maintenance recipes

### 14.1 Registry garbage collection

Task deletion removes the manifests of the task's images through the registry API with the orchestrator
credential ([tasks](tasks.md)). Blobs are reclaimed by GC.

**Automatic** (reconciler, every `SCANTOR_REGISTRY_GC_INTERVAL`, `0` disables):

```
1. acquire lock "registryGc" (lease 30 s, renewed while running)
2. wait until no revisionBuild job has cursor.phase == "push" (poll every 5 s; give up this round after 30 min)
3. exec in container scantor-registry:
     registry garbage-collect --delete-untagged /etc/distribution/config.yml      (timeout 30 min)
4. release the lock; update scantor_registry_gc_last_success_timestamp_seconds; log freed bytes
revisionBuild push phase (handshake with step 1–2, on the "waiting for push gate" event, tasks §9.7):
  a. set cursor.phase = "push" (w: majority)
  b. if lock "registryGc" is held: set cursor.phase = "waitRegistry", sleep 10 s, go to a
  c. write "push\n" to the push gate (fd 3) of scantor task build; the binary pushes;
     on its result event set cursor.phase = "finalize"
```

`--delete-untagged` is safe for scantor's images. Revisions are pushed with a tag (`<revisionId>`), and
the children of a tagged OCI index (BuildKit attestation manifests) are kept (verified on
`registry:3.1.2`: 0 manifests eligible after pushing a BuildKit index).

**Manual** (`just registry-gc`): stop the only pusher, collect, start again:

```sh
docker compose stop orchestrator
docker exec scantor-registry registry garbage-collect --delete-untagged /etc/distribution/config.yml
docker compose start orchestrator
```

A build interrupted by the stop goes back to `queued` (the stopping orchestrator requeues its job) and is
rebuilt from its snapshot after the restart ([data model](data-model.md) §6.4).

### 14.2 Docker prune

| Where | What | How |
|---|---|---|
| master, automatic | BuildKit cache | after builds, prune to `SCANTOR_BUILD_CACHE_MAX_BYTES` ([tasks](tasks.md)) |
| master, automatic | draft images, stale test-run containers, leftover `scantor-bundle/<uuid>:src\|build` tags of stopped bundle steps (older than `SCANTOR_BUILD_TIMEOUT` + 30 min + a margin, while no bundle step is running) | orchestrator GC ([tasks](tasks.md) §9.11) |
| every node, automatic | unreferenced task and base images, removed containers | node daemon ([nodes](nodes.md) §8) |
| manual, safe | dangling images | `docker image prune -f` |
| manual, safe | stopped scantor-managed containers | `docker container prune -f --filter label=scantor.managed=true` |
| manual, **never** | `docker system prune --volumes`, `docker volume prune` | would delete workspaces, editor homes and databases kept in volumes (data in host directories, §5.1, survives) |

### 14.3 Rotating infrastructure passwords after first init

MongoDB and RabbitMQ apply their root passwords only on first init. To rotate them:

```sh
new_mongo="$(openssl rand -hex 24)" new_rabbitmq="$(openssl rand -hex 24)"
# MongoDB: the container's environment still holds the user and the current password
docker exec -e NEW="$new_mongo" scantor-mongo sh -c 'mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" \
  -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin \
  --eval "db.getSiblingDB(\"admin\").changeUserPassword(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.NEW)"'
# RabbitMQ
docker exec -e NEW="$new_rabbitmq" scantor-rabbitmq sh -c 'rabbitmqctl --quiet change_password "$RABBITMQ_DEFAULT_USER" "$NEW"'
# then set SCANTOR_MONGO_PASSWORD and SCANTOR_RABBITMQ_PASSWORD in .env to the new values and recreate
# the services that use them (mongo and rabbitmq too, so their environment matches again)
docker compose up -d
```

RustFS and mongo-express read their secrets at every start: change `.env` and run
`docker compose up -d`.

### 14.4 Changing `SCANTOR_SECRET` (disaster recovery)

A new secret invalidates sessions, worker tokens, AMQP passwords of running scans, the registry signing
key and HTTP secret, the built-in node token, the tools and editor cookies, and every encrypted git
credential and config secret ([architecture](architecture.md) §9). Procedure:

1. Pause or cancel running scans.
2. Change the secret and `docker compose up -d`. The orchestrator rewrites the
   JWKS and the HTTP secret, and resets `scan-*` RabbitMQ users through the reconciler.
3. `docker compose restart registry node`.
4. Users re-enter git credentials and re-run scans that had secret config values, because those can no
   longer be decrypted.

API keys and remote node tokens survive, because they are stored as hashes.

### 14.5 Other recipes

| Task | Recipe |
|---|---|
| Inspect a stuck scan | `GET /api/scans/{id}/conditions`, `/inflight`, `/events`; RabbitMQ UI queue `scantor.scan.<id>` |
| Move the master to a new host | backup (§12) → restore on the new host with the same `.env` → change DNS. Remote nodes reconnect on their own. |
| Rename the compose project or the `mongo` service | not supported: the Traefik constraint and the replica-set member `mongo:27017` depend on them |
| Free disk on the master quickly | `just registry-gc`; delete old tasks; `docker builder prune --keep-storage <size>` |
| Remove a node resolver left behind (a decommissioned node, a stale resolver on the gateway) | stop the node daemon first, then `docker rm -f $(docker ps -aq --filter label=scantor.kind=resolver)`; a running daemon starts its resolver again ([nodes](nodes.md) §6.11.9) |

## 15. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| builds fail at push with `401`/`connection refused` to the realm | the master's host daemon cannot reach `${SCANTOR_PUBLIC_URL}/api/registry/token` (no hairpin NAT) | add `127.0.0.1 <domain>` to the master's `/etc/hosts`, or bind Traefik on all addresses |
| builds fail at push to `localhost:5000` | `SCANTOR_BIND_ADDRESS` excludes loopback (§1) | use `127.0.0.1` or `0.0.0.0` |
| registry restarts in a loop logging "waiting …" | the orchestrator has not booted (MongoDB, RabbitMQ or RustFS unhealthy) | check `docker compose ps` and the orchestrator logs |
| empty broker after recreating `rabbitmq` | `hostname` changed | keep `hostname: rabbitmq` |
| orchestrator exits at boot listing variables | startup guard (§8.2) | run `just init`, or set `SCANTOR_ALLOW_INSECURE_DEFAULTS=true` for local Traefik tests |
| AMQP over :443 times out | the client connects by IP, so no SNI is sent | use the hostname |
| large S3 uploads fail after 60 s | Traefik read timeout | raise `SCANTOR_TRAEFIK_READ_TIMEOUT` |
| `mongo` unhealthy after a rename | replica-set member host | keep the service name `mongo`, or `rs.reconfig` |
| every script run fails with 403 in its log; the orchestrator warned "the scripts network does not exist" | the compose file predates `scantor-scripts`, or the orchestrator or rustfs is not attached to it | update the compose file and recreate `orchestrator` and `rustfs` |
| the tunnel URL answers 421 Misdirected Request | the request reached the orchestrator from cloudflared with another `Host` (an "HTTP Host Header" override in the route, or `SCANTOR_TUNNEL_URL` names another host than the route), or with the tunnel host from another peer (the orchestrator could not resolve `cloudflared` on a network it shares, for example while cloudflared is down, or a client sent the tunnel host straight to the dashboard listener); the orchestrator logs the warning "misdirected tunnel request refused with 421" with `kind`, `host`, `peer` and `path` (at most once a minute per kind) | route the tunnel host to `http://orchestrator:3000` without a Host override, make `SCANTOR_TUNNEL_URL` match it, and check that `cloudflared` runs on `scantor-tunnel` (§10.2) |
| the tunnel URL answers Cloudflare's 502 or 1033, Traefik's "404 page not found", or loops in redirects | cloudflared is not connected (an empty or wrong token, or an egress firewall that blocks port 7844: its log shows `dial tcp …:7844: i/o timeout`, QUIC handshake timeouts or `edge discovery: error looking up Cloudflare edge IPs`), or the route's service is not `http://orchestrator:3000`: https or another name gives 502, and a route to Traefik never reaches the orchestrator (cloudflared shares no network with Traefik; Traefik has no router for the tunnel host and answers 404, and its `:80` redirects to https) | `docker compose ps cloudflared` and its logs; fix the token, allow outbound TCP and UDP 7844 to Cloudflare and the SRV lookup of `_v2-origintunneld._tcp.argotunnel.com`, or set the route's service URL to `http://orchestrator:3000` (§10.2) |
| a long request through the tunnel ends with Cloudflare's 524 | the response did not start within Cloudflare's 125 s Proxy Read Timeout | the orchestrator clamps `wait` to 90 s through the tunnel; for other long requests, such as a large inline export, use a background export or the public URL |
| large uploads through the tunnel fail with 413 | Cloudflare's request body limit (100 MB on the Free and Pro plans) | upload through the public URL |
| connecting claude.ai fails before or right after the consent page because its redirect URI is refused | `https://claude.ai` is missing from `SCANTOR_MCP_ALLOWED_REDIRECT_ORIGINS` | add it and recreate the orchestrator |
| no passkey sign-in on the tunnel URL | the passkey belongs to another relying-party ID (§10.2) | sign in with a password on the tunnel URL and add a passkey there, or set a `SCANTOR_PASSKEY_RP_ID` that is a registrable suffix of both hosts (changing it voids existing passkeys) |
| the CLI or an MCP client gets an HTML challenge page from the tunnel URL | Bot Fight Mode or another Cloudflare challenge | turn it off for the zone, or on Pro and above skip Super Bot Fight Mode for the tunnel host (§10.2) |
| a node's resolver is `failed` with `bindUnavailable` | rootless Docker with RootlessKit `--detach-netns` | §10.1, or `SCANTOR_NODE_DNS_MODE=disabled` |
| a node's resolver is `failed` with `bindInUse`, or a host DNS server no longer starts after the upgrade | a DNS server on the host holds or wants `0.0.0.0:53` | bind the host's DNS server to its interfaces (dnsmasq `bind-interfaces` or `except-interface=br-*`, unbound `interface:`) (§11) |
| a node's resolver is `unreachable` | the host firewall drops traffic from the worker subnet to the gateway's port 53 | allow it by address, UDP and TCP (§11) |
| a node's resolver is `degraded` (`upstreamUnreachable`) | outbound DNS is blocked except to the site's own resolver | allow UDP and TCP 53 to the upstream servers, or `SCANTOR_NODE_DNS_UPSTREAMS=host` (§11) |
| a node's resolver is `failed` with `createFailed` and a `detail` starting "resolver config:" | the node resolver configuration the daemon built from its environment and overrides is invalid (the daemon log has the whole error) | fix `SCANTOR_NODE_DNS_*` or `SCANTOR_NODE_EGRESS_DENY` on the node, or remove the node's `dns` daemon overrides ([nodes](nodes.md) §6.11.6) |
| workers of a node cannot resolve the master's hosts; the node's resolver logs "no usable host nameservers" | the node host's resolv.conf has no nameserver the resolver can use, so local names go to the upstream or root servers | give Docker a `dns` setting in `daemon.json` (§11) |
| the node page says the node "has not reported a valid daemon configuration"; daemon overrides answer 409 `notReported` | an older daemon, a daemon still connecting, or a report the orchestrator stored as null (its log says "node sent an invalid sub-report") | upgrade the daemon or wait for its first status; an invalid report names its issues in the orchestrator log |
| a `dns.upstreams` or `dns.rootServers` daemon override is refused with "private and special-purpose servers can only be configured in the node environment" | the server is in a private or special-purpose range, or (rejected by the daemon) inside the node's `SCANTOR_NODE_EGRESS_DENY` | set it in `SCANTOR_NODE_DNS_UPSTREAMS` or `SCANTOR_NODE_DNS_ROOT_SERVERS` on the node, which the resolver trusts ([nodes](nodes.md) §6.12.2) |
| `https://disclaimer.<domain>` answers Traefik's 502 | `SCANTOR_DISCLAIMER_URL` is empty, so the disclaimer listener (container port 3002) does not run | set it and recreate the orchestrator (§10.3) |
| the disclaimer page answers 421 `Misdirected Request: this listener serves only the disclaimer page.` | the request's host name is not that of `SCANTOR_DISCLAIMER_URL` (a tunnel route or a DNS name for another host) | make the route's host and `SCANTOR_DISCLAIMER_URL` agree (§10.3) |
| the disclaimer host answers 421 `Misdirected Request: the disclaimer page is served by its own listener.` | the route targets the dashboard listener (`:3000`) instead of `:3002` | point the Traefik, tunnel or proxy route at `orchestrator:3002` (§10.3) |
| a tunnel host answers 421 `Misdirected Request: without a tunnel URL the Cloudflare Tunnel serves only the disclaimer page.` | `SCANTOR_TUNNEL_URL` is empty, so the dashboard listener refuses every request from cloudflared (the orchestrator logs "misdirected tunnel request refused with 421" with `kind` `tunnel request without a tunnel URL`); the tunnel route targets `:3000` | point the disclaimer route at `http://orchestrator:3002` (§10.3), or set `SCANTOR_TUNNEL_URL` to serve the dashboard through the tunnel (§10.2) |
| the disclaimer page answers 404 | the page is not published: disabled, or its content is empty | enable it and save content under Admin → Disclaimer, or `scantor disclaimer set --enable` |
| the disclaimer page shows "[email protected]" instead of an email address (the browser console reports a blocked `/cdn-cgi/scripts/…/email-decode.min.js`) | Cloudflare's Email Address Obfuscation rewrote the address, and the page's CSP blocks its decoder script | turn Email Obfuscation off for the disclaimer host with a configuration rule, or wrap the address in `<!--email_off-->` … `<!--/email_off-->` (§10.3) |
| the orchestrator exits: `SCANTOR_DISCLAIMER_URL must have another host name than …` | the disclaimer host name equals another host name of the master (often `localhost` in development) | use a host name of its own, in development `http://disclaimer.localhost:3002` (§10.3) |
| every visitor hits the submission limit; the orchestrator warned about `SCANTOR_TRUST_PROXY=false` | behind Traefik the page sees Traefik's address for every visitor (or rootless Docker's builtin port driver hides addresses) | set `SCANTOR_TRUST_PROXY=true`, or serve the page through the tunnel (§10.1, §10.3) |
| scans stay pending with `optOutNotApplied`, test runs fail with "the opt-out list is not enforced on the built-in node" | `SCANTOR_OPT_OUT_ENFORCEMENT=strict` and the nodes do not report the required revision (`scantor opt-outs blocklist`): rootless Docker with a detached network namespace (`bridgeNotFound`), no `nf_tables` (`nftFailed`), or daemons of the previous minor version | fix the nodes ([nodes](nodes.md) §9.4, §13), upgrade them, or set `bestEffort` (§10.3) |
| a node's metrics have no network section and `metrics.helper` is `failed` | the metrics helper cannot be created (`noImage`: the daemon is not a container of the engine it controls; `createFailed`, `startFailed`), keeps exiting (`exited`) or stopped sampling (`stale`, `unreadable`) | the daemon log names the cause; `docker logs` and `docker inspect` of `scantor-metrics-<nodeId>` on the node host ([nodes](nodes.md) §6.13.3) |
| a rootless node reports no CPU usage (or no usage at all) of its workers | the user's cgroup lacks delegated controllers (only `memory` and `pids` by default), so the stats API returns zeros | a drop-in for `user@.service` with `Delegate=cpu cpuset io memory pids` (§10.1) |
| workers see lookup timeouts and SERVFAIL at high query rates, the kernel log says `nf_conntrack: table full, dropping packet`, or `info.resolver.stats.conntrackUsed` approaches 1 | Docker's embedded DNS opens a new socket for every forwarded query, so every lookup of a worker creates a connection-tracking entry on the host that lives about 30 s (UDP); with a table of 262144 entries that is about 8700 new lookups per second for the whole host, A and AAAA counting twice, next to the workers' own connections | raise the table: `sysctl -w net.netfilter.nf_conntrack_max=1048576` (persist it in `/etc/sysctl.d/`; about 300 bytes of kernel memory per entry), optionally `net.netfilter.nf_conntrack_udp_timeout=10`; raise `net.core.rmem_max` (the resolver asks for up to 4 MiB of receive buffer) for bursts; lower `processes` or spread the scan over more nodes |

## 16. Decisions made in this document

Decisions 1, 3, 4 and 7 are approved by the lead, and 5 follows a lead ruling. The rest, including the
fixed subdomains of 14, are flagged for lead review:

1. **Editor origin on a second container port (3001)**, served by a dedicated listener in the
   orchestrator process ([editor](editor.md) §8), instead of a second publication of port 3000. Traefik's
   editor router targets 3001.
2. **The orchestrator ensures** the network `scantor-egress` and the volumes `scantor-workspaces` and
   `scantor-editor-home` at boot. Compose does not create unused networks or volumes (verified).
3. **New volume `scantor-editor-home`** for per-user editor homes ([editor](editor.md)).
4. **`REGISTRY_HTTP_SECRET` is derived** (HKDF label `registry-http`) and written next to the JWKS. The
   registry wrapper waits for both files.
5. **Compose files carry no defaults** (`${VAR}` only); `just init` merges `.env.example` into `.env`;
   every stack recipe runs it first. The only exception (lead ruling) is the prod image prefix
   `${SCANTOR_IMAGE_PREFIX-ghcr.io/lonetis/}`, so an explicitly empty prefix is honoured.
6. **Only the orchestrator and Traefik use `env_file: .env`**; the built-in node gets an explicit list
   including `SCANTOR_SECRET`. The master maps `SCANTOR_BUILTIN_NODE_MAX_WORKERS` and
   `SCANTOR_BUILTIN_NODE_DIND` onto the daemon variables.
7. **Dev images are tagged `dev`** (`scantor:dev`, `scantor-editor:dev`, `scantor-base-*:dev`, and the
   dev orchestrator image `scantor-orchestrator-dev:dev`) and are built only by `docker buildx bake`
   (lead ruling). The dev and prod compose files never build; a Go change needs `just up`, not a
   host-built binary.
8. **mongo-express** stays in the default stack (decisions §8). Its cookie and session secrets share
   `SCANTOR_MONGO_EXPRESS_SECRET`.
9. **Analytics MongoDB user** `SCANTOR_MONGO_ANALYTICS_USER` / `_PASSWORD` is created only while
   something connects with it: the MongoDB TCP router (`SCANTOR_EXPOSE_MONGO=true`) or a read-only
   mongo-express (`SCANTOR_MONGO_EXPRESS_READONLY=true`, the shipped value). mongo-express's own
   `readOnly` option only hides its write controls, so a read-only mongo-express needs a read-only
   database user; its password is then a core secret of the startup guard (§8.2).
10. **Automatic registry GC** with the `registryGc` lock and a push-phase handshake (§14.1), interval
    `SCANTOR_REGISTRY_GC_INTERVAL`.
11. **Metric names** as in §13.1, the single catalogue (ingestor names and labels as in [queue](queue.md) §6.11).
12. **The DNS provider** is configurable (`SCANTOR_ACME_DNS_PROVIDER`; Cloudflare is the primary, tested provider). Provider credentials go
    into `.env` and reach Traefik through `env_file`.
13. **`SCANTOR_RABBITMQ_DISK_FREE_LIMIT`** ships with a development-friendly value in `.env.example`.
    Production operators should raise it to at least `5GiB`.
14. **Fixed Traefik subdomains** (`editor`, `disclaimer`, `registry`, `s3`, `amqp`, `mongo`, `rabbitmq`,
    `mongo-express`, `rustfs`, `traefik`) instead of per-router subdomain variables, so the admin-tool
    hosts always match [auth](auth.md) §11. A Traefik file provider on `./traefik/dynamic` carries
    optional TLS settings (default certificate, lead ruling).
15. **`scantor-scripts` is a compose network** (`internal: true`), not one the orchestrator creates, because two
    compose services (orchestrator, rustfs) must join it; script-run containers join it by name. Script-run
    variables are orchestrator-only and reach it through `env_file`, so compose passes none of them.
16. **An optional Cloudflare Tunnel as a second origin** (service `cloudflared`, profile `cloudflare-tunnel`,
    [architecture](architecture.md) D25): the published application route targets `orchestrator:3000`, never
    Traefik, because the orchestrator recognises a tunnel request by its socket peer and Traefik's entrypoints
    overwrite `X-Forwarded-For`. The peer is the fixed service name `cloudflared`, so the feature adds only two
    variables (`SCANTOR_TUNNEL_URL`, `SCANTOR_CLOUDFLARE_TUNNEL_TOKEN`); the token reaches cloudflared through
    `environment` only, and its metrics listener stays on the container's loopback.
17. **The node resolver and daemon override variables reach the built-in node unchanged** (no
    `SCANTOR_BUILTIN_NODE_*` alias): the master needs no other default than remote nodes, and the compose files pass
    each as a plain `${VAR}` to the `node` service. The resolver itself needs no compose service: the daemon runs it
    as a managed container ([nodes](nodes.md) §6.11), so `docker compose down` leaves it running like the workers.
18. **Group workspaces live in `scantor-workspaces`** (subpath `groups/<groupId>`, next to the personal `<userId>`
    directories) instead of in a volume per group: no new volume, data-location variable or backup step, the
    subpath mounts of editors and helpers work unchanged, and moving a task or script between spaces is one
    `rename` inside one volume, done by the `move` helper, which mounts the whole volume ([editor](editor.md) §9.4).
    Groups have no editor home: the editor and its home stay per user.
19. **The disclaimer page is a third listener of the orchestrator** (container port 3002, [architecture](architecture.md)
    D29) reached through a fixed Traefik subdomain `disclaimer.<domain>` (router `scantor-disclaimer`), an optional
    second tunnel route of any host, or the direct port `SCANTOR_DISCLAIMER_PORT` of the ports overlay, instead of a
    path on the dashboard: an anonymous public page shares no origin, cookie or route table with the dashboard, and
    one host name per listener keeps the 421 rules simple. A tunnel may serve the page alone (the profile then needs
    only `SCANTOR_DISCLAIMER_URL`). The orchestrator's `scantor` attachment gets `gw_priority: 1`, because it is also
    attached to `scantor-sandbox`, whose bridge carries the built-in node's opt-out table, and its own outbound
    traffic must never depend on the order in which Docker picks a default route. The netpol helper needs
    `nftables` in the scantor image; no service, volume or data-location variable is added.
20. **The metrics helper is no compose service** ([architecture](architecture.md) D31): the node daemon creates it from
    its own image on every node, the built-in one included, so the master's compose files gain only the variable
    `SCANTOR_NODE_METRICS_HELPER` of the `node` service, and remote nodes need no change of their join command. It
    binds no port, so no port, router or firewall rule is added, and it goes with its daemon, so `docker compose down`
    removes it too.

## 17. Backbone change requests (written here as if applied)

- [architecture](architecture.md) §4.1 boot step 6: also write `http-secret`, ensure the network
  `scantor-egress` and the volumes `scantor-workspaces` and `scantor-editor-home`, and start the
  background pull of the editor image.
- [architecture](architecture.md) §9: add the HKDF label `registry-http` (`REGISTRY_HTTP_SECRET`).
- [architecture](architecture.md) §4.5 and §6.3: add the volume `scantor-editor-home`; the editor origin
  is container port 3001 ([editor](editor.md) §12).
- [api](api.md) §6: the orchestrator registry credential is allowed `pull`, `push` **and `delete`** on
  `tasks/*`. Task deletion deletes manifests through the registry API, and distribution requires the
  `delete` action for that.

## 18. Future extensions

| Extension | How the design accommodates it |
|---|---|
| Multi-replica orchestrator / split components | Same image with `SCANTOR_COMPONENTS=ingestor,reconciler` as an extra service. Locks and leased jobs already make loops singleton-safe. Process-local state needs a shared store first ([architecture](architecture.md) §14): the in-flight store, which the reconciler reads but only `api` fills (so `api` and `reconciler` must run in one process until then), the metrics registry (`/api/metrics` shows the counters of its own process only), MCP internal capabilities, editor one-time codes and SSE streams. The editor listener and helper runner must stay on the host with the Docker socket. |
| Prometheus/Grafana containers | An opt-in compose profile `monitoring` scraping `/api/metrics` (admin key) and `registry:5001`, and RabbitMQ's Prometheus endpoint once it can listen only on the `scantor` network (never on `scantor-sandbox`, §4.4). |
| Registry S3 backend on RustFS | Registry env `REGISTRY_STORAGE=s3` + `REGISTRY_STORAGE_S3_*` (verified working), optionally `REDIRECTENDPOINT` to `SCANTOR_S3_PUBLIC_URL`; backups then cover one store. |
| Docker socket proxy for Traefik | Replace the read-only socket mount with a `tecnativa/docker-socket-proxy` sidecar on an internal network. |
| Multi-node MongoDB / RabbitMQ clusters | The keyFile would be derived from a secret instead of random; the RabbitMQ topology is already quorum-queue based. |
| Hot standby / point-in-time restore | MongoDB already runs as a replica set (`--oplog` dumps); add a second member. |
| Revision retention (prune old revision images) | The registry GC already exists; a retention job would delete manifests of revisions no scan references. |
| Quotas for workspace volumes | XFS project quotas or a volume per space; helpers already measure the size of each workspace (personal or group). |
| Kubernetes deployment | Every component is a stateless container plus the stateful services above; nodes already connect outbound, so a Helm chart maps one-to-one. |
| Cloudflare Access on the tunnel URL | The orchestrator would verify the `Cf-Access-Jwt-Assertion` of tunnel requests against the team's keys; tunnel requests are already classified per request ([auth](auth.md) §4.5), so the check would join that classification. |
