# CLAUDE.md — scantor

scantor is a self-hosted platform that runs user-defined scanning tasks (Python, TypeScript, JavaScript,
Go) at large scale on many Docker hosts, including hosts behind firewalls. Users author tasks in a
browser editor, with the CLI or through an LLM agent over MCP, publish immutable revisions, start scans
that fan out into millions of analyses, query and export the typed results, and evaluate them with
Python scripts that run on the master.

This file is the index for agents developing this repository. `README.md` is user-facing only.

## Repository layout

| Path | Contents |
|---|---|
| `cmd/scantor/`, `internal/` | the single Go binary (module root `go.mod`): CLI, node daemon, node resolver (`internal/resolver`, the only zdns importer), node metrics readers (`internal/hostmetrics`), export writer (`internal/exporttables`, the only parquet-go importer), runtime, task and script build pipeline, workspace helpers, templates, conformance harness, shared packages |
| `orchestrator/` | Nuxt 4 + Nuxt UI 4 app: `app/` (UI), `server/` (`api/` routes, `routes/` `/mcp` and the export links `/dl`, `middleware/`, `plugins/`, `services/`, `utils/`), `shared/` (types, zod schemas), `test/` (vitest) |
| `connectors/` | per-language connector libraries (`python`, `js` = `@scantor/connector` for TS and JS, `go`); each Dockerfile builds a base image; `python` also holds the script SDK `scantor.script` |
| `scaffolds/` | task starters per language (rendered by `scantor init`; Go `go.mod`/`go.sum` stored as `*.tmpl`) and the script starter `python-script/` (`scantor scripts init`, `createScript`) |
| `tasks/` | example tasks; together they cover every language and every template |
| `schemas/` | canonical JSON: manifest, script manifest, describe output, bundle info, export writer header and result (`export-writer.schema.json`), export manifest (`export-manifest.schema.json`), `languages.json`, `managed-labels.json`, `daemon-overrides.json` (overridable daemon keys and bounds), protocol, AMQP messages, templates (+ fixtures) |
| `editor/` | `scantor-editor` image (code-server); its `toolchain` stage is also the devcontainer |
| `tests/` | dockerized Playwright suites, shared corpora, fixture tasks and scripts (`fixtures/tasks/`, `fixtures/scripts/`; `files-report` is the end-to-end script the scripts guide quotes), `FEATURES.md`, generated `TESTS.md` |
| `docs/`, `docs/guide/` | internal specifications; user guides (embedded into the binary and the orchestrator image, served over MCP) |
| `docs/screenshots/` | web UI screenshots (`web-ui-{light,dark}.png`, 1440×900, scan page) for the README; retake both themes together after a visible UI change |
| `brand/` | logos, marks, favicons, README artwork and colors; used in place (never copied) by the README header and the orchestrator, which serves `favicons/` at its root and bundles the logos through the `#brand` alias |
| `skills/`, `.claude-plugin/`, `.mcp.json` | agent skills shipped as a Claude Code plugin, and the MCP client config |
| `traefik/dynamic/` | Traefik file-provider directory (empty by default) |
| `.devcontainer/`, `.github/workflows/`, `.github/scripts/` | devcontainer; CI (`images.yml`, `release.yml`, `test.yml`) and its step scripts |
| root files | `Dockerfile` (scantor image), `docker-bake.hcl` (every image build), `docker-compose.{dev,prod,tests}.yml`, `docker-compose.ports.yml` (direct ports overlay, selected by `COMPOSE_FILE`), `justfile`, `scantor.sh` (CLI docker shim), `embed.go`, `.env.example` |

## Terminology

The glossary in [docs/architecture.md](docs/architecture.md) §2 is binding in code, API, UI and docs,
including its "Not" column; `tests/scripts/check-terms.mjs` enforces a subset for the UI, guides and
README. The most important terms:

| Term | Meaning |
|---|---|
| master / orchestrator | the central deployment / its Nuxt app (UI, REST `/api/*`, `/mcp`, editor origin, ingestor, reconciler) |
| tunnel / tunnel URL / tunnel request | the optional Cloudflare Tunnel of the master (service `cloudflared`, profile `cloudflare-tunnel`, routed straight to `orchestrator:3000`) / `SCANTOR_TUNNEL_URL`, a second https origin for the dashboard, REST API and `/mcp` only (`SCANTOR_PUBLIC_URL` stays canonical) / a request whose socket peer is `cloudflared` **and** whose `Host` is the tunnel host; never "external URL"; write "Cloudflare Tunnel" or "tunnel URL" where "SSH tunnel" could be meant |
| node (built-in, remote) | a Docker host running a node daemon (`scantor node`); never "agent" or "runner" |
| node resolver | the DNS server of a node: one host-network container `scantor-dns-<nodeId>-<hash12>` (kind `resolver`, the daemon's own image, `scantor node resolver serve`) bound only to port 53 of the worker network's gateway, resolving through zdns recursively (upstream servers) or iteratively (root servers); say "upstream servers", "root servers", "host nameservers"; never "DNS proxy" or "zdns server" |
| node metrics / metrics helper | what a node daemon measures about its host (CPU, memory, load, disk, network) and its workers and sends with each status (`metrics`, `workerMetrics`) / the container `scantor-metrics-<nodeId>` (kind `metrics`) the daemon runs from its own image on the host network (`scantor node metrics serve`, user 65534, no capability, mount or port) to read the host's interface counters, removed when the daemon stops; never "telemetry", "stats" (as a name), "monitoring data" / never "exporter", "node_exporter", "sidecar", "agent" |
| node allocation / scan node limit | an admin-set number of a scan's runners that placement keeps on one node (they wait for it, never elsewhere) / an admin-set maximum of a scan's runners on one node (0 = none); both per node in the top-level scan field `nodeAllocations` (never in `settings`), runners only, the other runners float (D32, [docs/nodes.md](docs/nodes.md) §12.9); never "assignment", "pin", "reservation", "affinity" / never "quota", "cap", "override" |
| node canvas | the graphical view of `/admin/nodes` (default; `?view=table` is the table): the master card holding the built-in node's card, a card per remote node with its node metrics and workers by scan and the controls of its node and node allocations, edges from the master, drawn with vue-flow from one 5 s poll of `getNodeOverview` ([docs/ui.md](docs/ui.md) §5.15); never "topology", "map", "graph", "diagram" |
| daemon configuration / daemon override | what a node daemon runs with (environment or defaults with overrides applied; reported, never secrets) / an admin-set value replacing one of it in the running daemon instance until it stops; never "node settings", "runtime config", "effective configuration", "runtime override"; the persistent `Node.maxWorkers` is the "admin worker limit", never an override |
| space / personal space / group space | where a resource lives and who may access it: a user's personal space (`spaceId` = user id, `groupId` null) or a group's space (`spaceId` = `groupId`); every task, script, scan, upload and credential is in one, derived documents in their parent's; `userId` is only the immutable **creator** and authorizes nothing; "owner" means the space (its user, or the group's members); never "namespace", "tenant", "scope" |
| group / member / group workspace / qualified name | an admin-managed set of users with identical access (no roles; `groups.memberIds`) / a user in it / the group's workspace, subpath `groups/<groupId>` of `scantor-workspaces`, mounted at `/home/coder/groups/<groupName>` in each member's editor / `<group>/<name>` for a group's task or script (`team-a/echo@3`); a bare name is always the caller's personal space; never "team", "organisation", "org" or "project" for a group; a node pool is never a group |
| task | a folder in a space: `scantor.yaml` (manifest), `Dockerfile` (`FROM ${SCANTOR_BASE}`), entry file with types and `schedule`/`run`; name unique per space |
| revision | an immutable numbered build of a task (`echo@3`); never "version" or "release" |
| template | a reusable schedule implemented once in Go (`single`, `list`, `range`, `repeat`, `tranco`, `crux`, `cidr`) |
| scan / analysis | one execution of a revision / one unit of work `<scanId>-<seq>` ending in a result or an error |
| task config / scan config / analysis config | behaviour per scan / input of `schedule` / input of one `run` |
| scan settings | platform knobs: `workers`, `processes`, `timeoutMs`, `maxAttempts`, `backoff`, `resources`, … |
| worker / process | a container running a revision for one scan (scheduler or runner) / one connector process inside it |
| runtime / connector | the Go process injected into every task container / the per-language library the task code imports |
| script / script run | a Python folder `.scripts/<name>` of a space (`scantor-script.yaml`, `Dockerfile`, entry; name unique per space) that evaluates the results and files of the scans of its space, without revisions / one execution of a snapshot of it in one container `scantor-s-<id>` on the master, in the script's space, its `userId` the starter, ending `completed`, `failed` or `cancelled`; never "notebook", "job", "plugin" or "evaluation" |
| script runtime API / output / checkpoint | `/api/script-runtime/*`, the only API a script-run container calls (run-scoped `ssr_…` token) / a file a script run stores (never "artifact") / JSON state a restart with resume continues from |
| bundle / bundle run | a gzip Docker image archive of one ready revision with the runtime and the revision's defaults baked in (`localhost/scantor/<task>:<n>`, file `<task>-<n>-<os>-<arch>.bundle.tar.gz`), created per revision by the `bundle` job / one `docker run` of it outside the platform in bundle mode (`scantor runtime bundle`), ending with plain result files under `/work`; never "artifact", "export", "package", "release" or "version" / never "scan", "test run", "job" or "local run" |
| disclaimer page / disclaimer content / disclaimer URL | the one public page of a master, served by the disclaimer listener (container port 3002) at a host name of its own / its admin-written Markdown or HTML with the placeholders `{{optOutForm}}`, `{{disclaimerUrl}}`, `{{visitorIp}}` (`meta` `disclaimer`) / `SCANTOR_DISCLAIMER_URL`, also handed to task code (`ctx.disclaimer_url`, `ctx.disclaimerUrl`, `ctx.DisclaimerURL()`) while the page is published; never "landing page", "abuse page", "info page"; never "template" for the content |
| opt-out form / opt-out request / opt-out target | the form `{{optOutForm}}` renders, accepting requests only while the page is published with it / one anonymous submission of 1–32 targets, `pending` until an admin approves (all or some) or rejects it (`optOutRequests`; its id is `optOutRequestId`, never `requestId`, which is the HTTP request id) / an IP address, CIDR range, domain (with its subdomains) or AS number (`AS64500`) in canonical form; never "ticket", "complaint" |
| opt-out / opt-out list | one entry no worker may reach (`optOuts`, admin-only, no space), from an approval or created by an admin / all of them; never "exclusion", "block rule", "blacklist", "deny list" (that is `SCANTOR_NODE_EGRESS_DENY`) |
| blocklist / opt-out refresh / opt-out table | the compiled opt-out list the nodes enforce: aggregated prefixes and domain names with `revision`, `requiredRevision` (advances only when the address coverage grows) and `sha256` (`meta` `optOutBlocklist`) / the reconciler job `optOutRefresh` that resolves domains and AS numbers once a day and on every change and compiles the blocklist (previews of pending requests: job `optOutPreview`) / the nftables table `inet scantor_optout` on a node's worker bridges; never "deny list", "firewall list", "sync" |
| export / parquet export / export table / part | a rendering of a scan's selected analyses by the `export` job: one JSONL or CSV file, or a parquet export / an export of format `parquet` under `exports/<scanId>/<exportId>/`: export tables in parts, the export manifest, `SHA256SUMS`, index lists and download lists; it links the scan's files and never copies them / `analyses` or `files`, typed Parquet (columns from the revision's schemas, snapshotted in `source-<id>.json` at the first start) / one seq range of both tables (`part-<n5>-<writeId>.parquet`) with its download lists; never "dump", "snapshot", "dataset", "archive", "package" or "artifact" / never "shard" or "chunk" |
| export writer | the hidden subprocess `scantor exports write-parquet` that writes the two table files of one part from masked row lines (`internal/exporttables`); never "exporter" or "converter" |
| export manifest / download list | `manifest.json` of a parquet export (`schemas/export-manifest.schema.json`, `formatVersion` 1; no link, seal or secret, and no URL but `downloads.filesOrigin`, the origin of `SCANTOR_S3_PUBLIC_URL`) / `index.txt`, `index.aria2` and `lists/files-<n5>-<writeId>.{txt,aria2,sha256}`: relative and secret-free; never "manifest" alone (that is `scantor.yaml`) / never "file list" or "URL list" |
| export link / file seal | `<SCANTOR_PUBLIC_URL>/dl/<exportId>/sdl_…/`, the per-user secret base URL of a ready parquet export, a bearer credential minted per call by `getExportLinks` (HKDF `export-link`, user id and link epoch inside, never stored, never over MCP) / the per-file path segment below an export link that proves a file belongs to the export, minted only by the export job, not secret; never "share link", "public link", "signed URL", "presigned URL" (that is S3's), "capability" (MCP's) or "grant" / never "token" or "signature" |

## Architecture in ten lines

1. One static Go binary is the CLI, the node daemon (with its node resolver, hidden `scantor node resolver serve | healthcheck | probe`), the runtime (`scantor runtime`), the task pipeline (`scantor task pack | check-static | build | bundle`, and `scantor script build`), the export writer (hidden `scantor exports write-parquet`, the only parquet-go user) and the workspace helpers.
2. The orchestrator is one Node process; `SCANTOR_COMPONENTS` selects `api`, `ingestor`, `reconciler`. Infra: MongoDB (rs0), RabbitMQ, RustFS (S3), registry, optional Traefik and Cloudflare Tunnel (`cloudflared`, a second origin for the dashboard, REST API and `/mcp` only, plus the disclaimer page through a second route). While `SCANTOR_DISCLAIMER_URL` is set, `api` also runs the disclaimer listener (container port 3002): the master's one public page and its opt-out form, at a host name of its own, script-free and rate-limited.
3. Handlers only record intent; the level-triggered reconciler converges (topology, placement, assignments, completion); leased jobs do long work (builds, test runs, deletes, retries, exports (a parquet export writes resumable parts, each with one export writer subprocess in a writer slot, committed under a fence), bundles, the daily opt-out refresh that resolves domains and AS numbers and compiles the blocklist, and the previews of opt-out requests).
4. Nodes connect outbound only: they long-poll their desired workers, daemon overrides and the blocklist descriptor and reconcile local containers; each runs a node resolver (zdns, host network, bound to its worker network's gateway :53) that new workers use as their DNS server while it is ready (D26); their netpol helper installs the opt-out table on the worker bridges, the node resolver refuses opted-out domains, and in strict mode placement, worker creation and test runs wait for nodes that enforce the required revision (D30); every status carries the node metrics (host from `/proc`, workers from the Docker stats API, network from the metrics helper on the host network, D31); every consumer injects the runtime binary into task containers (never baked into images, except into bundles, D24).
5. Workers run the task image; the runtime speaks NDJSON over fd 3/4 with connector processes. Templates and all retry, timeout, upload and error logic live once in Go.
6. The scheduler streams `schedule` output into a per-scan quorum queue (confirms, backpressure, checkpoints); runners consume with prefetch 1 per process and retry through delayed delivery.
7. The ingestor writes analyses with guarded upserts keyed `<scanId>-<seq>`; the recount is authoritative and completion is one conditional update.
8. Every resource lives in one space, a user's personal space or an admin-managed group's (D28): access, caps, quotas, notifications and purges key on `spaceId`, never on `userId` (the creator). The orchestrator never touches workspace content; throwaway helper containers do, each on one space's workspace (`<userId>` or `groups/<groupId>`). Every internal key derives from `SCANTOR_SECRET` (HKDF).
9. MCP tools are generated from the OpenAPI document (`x-mcp`) and executed through the REST routes.
10. A script run snapshots `.scripts/<name>`, builds a local image (never pushed) and runs one container `scantor-s-<runId>` on the master, attached only to the internal network `scantor-scripts`; the code reads scans of the script's space solely through `/api/script-runtime/*`, and the run's job adopts the container after an orchestrator restart.

Details, flows and decisions: [docs/architecture.md](docs/architecture.md) (spaces, groups and moves: §11.10; the disclaimer page, opt-out requests and enforcement: §11.11; parquet exports and export links: §11.12); scripts: [docs/scripts.md](docs/scripts.md).

## Running things

Every recipe runs its tools in containers; the host needs only Docker, `just` and git. `just --list`
shows all recipes ([docs/development.md](docs/development.md) §4).

| Recipe | Does |
|---|---|
| `just init` | create or complete `.env` from `.env.example` (random secrets) and the cache volumes |
| `just up` / `just down` | build every dev image from source and start `docker-compose.dev.yml` / stop it (volumes kept) |
| `just logs [service…]`, `just ps`, `just restart [service…]` | follow logs, list services and scantor containers, restart |
| `just cli <args>`, `just dev-run <dir>` | the CLI of `scantor:dev` through `scantor.sh` (`SCANTOR_URL`, `SCANTOR_TOKEN` from the shell) |
| `just build`, `just build-images [targets]` | native binary into `bin/` (never used by the stack); bake targets with tag `dev` |
| `just test` | unit suites, then the dockerized Playwright suite |
| `just test-unit`, `just test-go [pkgs]`, `just test-orchestrator [filter]`, `just test-connectors`, `just test-conformance` | unit layers |
| `just test-e2e [args]`, `just test-api`, `just test-ui` | Playwright suite (args go to `playwright test`) |
| `just test-up`, `just test-exec [args]`, `just test-down` | start a kept-alive test stack (`SCANTOR_TEST_KEEP_ALIVE=true`), re-run Playwright in it, tear it down |
| `just test-go-integration`, `just test-orchestrator-integration` | Docker-backed integration tests |
| `just lint`, `just typecheck`, `just fmt` | linters (incl. terminology, `.env.example`, compose), type checks, formatters |
| `just docs [--check]` | regenerate `docs/guide/cli.md` and guide snippet includes |
| `just test-index [--check]` | regenerate `tests/TESTS.md` |
| `just prune`, `just purge` | wipe the dev platform / also caches and dev images |

Run the narrowest suite first (`just test-go ./internal/taskpipe/...`, `just test-orchestrator test/services/query`).

## Conventions

- **Configuration only through environment variables**, documented (with defaults) only in `.env.example`; docs name
  variables but never state defaults. There are two exceptions. Daemon overrides (D27): admins set them through the
  API for one running node daemon instance, they arrive with its assignments, end when it stops and are never
  persisted on the node; only the keys of `schemas/daemon-overrides.json` within the environment bounds, and only
  those the node's `SCANTOR_NODE_OVERRIDES` allows. Admin-managed instance data (D29): the disclaimer content and
  the opt-out list live in MongoDB and change only through the admin API (dashboard, CLI, MCP); the disclaimer URL,
  the enforcement mode, the refresh's DNS servers and RIPEstat URL, the request retention and the submission limit
  stay in the environment, and opt-out enforcement is never a daemon override. The orchestrator reads the
  environment only in `server/utils/config.ts`; each Go component has exactly one `LoadConfig` built on
  `internal/envconf`, and only `internal/cli` passes `os.Getenv`/`os.LookupEnv` in. Compose passes `${VAR}` without
  defaults. Dev secrets end in `-insecure-dev`.
- **camelCase JSON** everywhere (TS, Go, Python wire, Mongo); ids are uuid v4 except analysis ids.
- **Origins**: a dashboard, REST or `/mcp` URL in a response comes from `SCANTOR_PUBLIC_URL` or, for a tunnel
  request, from `SCANTOR_TUNNEL_URL` (`originUrlOf(config, requestOriginOf(event))`, `server/utils/tunnel.ts`), never
  from `Host`. Every other URL keeps its own source and never uses the tunnel URL: node and worker URLs (API, AMQP,
  S3, registry) follow the node's endpoint profile ([docs/architecture.md](docs/architecture.md) §8), browsers get the
  editor from `SCANTOR_EDITOR_URL` and presigned downloads from `SCANTOR_S3_PUBLIC_URL`, the disclaimer URL (the
  dashboard's link, `{{disclaimerUrl}}`, bootstrap and test runs) is always `SCANTOR_DISCLAIMER_URL`, export links
  always use `SCANTOR_PUBLIC_URL` (also for a tunnel request; `/dl` is refused through the tunnel) and their redirects
  target `SCANTOR_S3_PUBLIC_URL`, and the registry token realm, join commands, the setup link and notification links
  use `SCANTOR_PUBLIC_URL`.
- **Ownership** (access by space, D28) through `server/utils/authz.ts` only: `requireUser`/`requireAdmin`;
  `accessFilter` for lists (the caller's spaces, `spacesOf` = own id + fresh `groupIds`; admins everything; at most
  one selector of `group`, `userId` = that personal space, `mine`); `referenceFilter` for the one-space credential and
  upload lists (`group`, or `userId` = that personal space for admins); `loadOwned` (`{_id, spaceId ∈ spacesOf}`, admins `{_id}`), `loadOwnedScan`, `loadOwnedScriptRun`;
  `resolveTask`/`resolveScript` (an id, a bare name = the caller's personal space also for admins, or
  `<group>/<name>`); `resolveGroup` (member or admin, else 404); `resolveTargetSpace` (where a create or a move
  lands: null = the caller's personal space); `spaceRef` (a reference in a create body must lie in the target space,
  never by admin power); script-run tokens: `requireScriptRun`, `loadRunScan` (the run's space). The one
  principal-less exception is the `/dl` decision (`services/exports/link-access.ts`), which applies `loadOwned`'s rule
  to the link token's user, with admin access only for a token minted with admin power. Always `await`
  `accessFilter`/`referenceFilter` and never cast them: a pending Promise used as a filter matches every document.
  Order 401 → 404 → 403; another space's resource is 404 `notFound`, never 403, and error details carry counts, never
  ids of other spaces. `userId` is the creator, comes from the principal, never the body, and authorizes nothing;
  request objects never go into Mongo filters. `{task}`/`{script}` parameters allow `QUALIFIED_NAME_MAX_LENGTH`
  (`shared/utils/slug.ts`) in the route meta and the zod schema.
- **Routes**: one file per method (`server/api/scans/[scanId]/pause.post.ts`), bracket names equal
  OpenAPI parameter names. The first statement is `defineRouteMeta` with a static object of plain
  literals only (no negative numbers, template literals or strings with both quote kinds;
  `test/api/route-meta.test.ts`). `operationId` camelCase verb-first; `x-scantor-scope`; `x-mcp` (curated,
  no fixed tool cap); `x-admin-only` iff scope `admin`; `x-read-only` for side-effect-free POSTs. Thin
  handlers: validate with `validateBody/Query/Params` (params, then the resource lookup, then the body, so a
  malformed or unknown id is 404 whatever the body), throw only `apiError(code)`, long work becomes a
  job. Checklist: [docs/development.md](docs/development.md) §9.1.
- **No language switch** anywhere: language knowledge lives in `schemas/languages.json` and the base
  image ENV contract. Scripts too: a language supports scripts through the optional `script` object of
  its row (`entry`, `scaffold`, `guide`) and the base image's `SCANTOR_SCRIPT_CMD`.
- **Managed labels**: every container and network scantor creates gets `ManagedLabels()` (Go
  `internal/container`) / `managedLabels()` (TS `server/utils/labels.ts`), both from
  `schemas/managed-labels.json`; containers are recognised by labels and name prefix. Docker access only
  through `moby/moby/client` wrapped by `internal/container` (`github.com/docker/docker` is forbidden).
- **Containers-only recipes**: recipes call only `docker`, `git` and POSIX tools on the host; tool
  images are pinned at the top of the `justfile`; containers they create carry `scantor.dev=true` or
  `scantor.test=true`.
- **Healthchecks everywhere**: every compose service defines one (`lint-compose`), except a one-shot service such as
  `data-init` (`restart: "no"`, dependents wait for `service_completed_successfully`); every long-running container
  scantor creates sets one in its spec (runtime containers `container.RuntimeHealthcheck` in Go and
  `RUNTIME_HEALTHCHECK` in `server/utils/docker.ts`, the editor `EDITOR_HEALTHCHECK`, the node resolver
  `container.ResolverHealthcheck`, the metrics helper `container.MetricsHealthcheck`), one-shot containers (also the resolver probe) set `NONE`. Health is
  informational: nothing restarts a container because of it, with one exception: the node resolver's health gates
  its blue/green replacement and the worker DNS choice, and the daemon restarts a resolver that stays unhealthy for
  another reason than its upstream servers or a bind error.
- **Data locations**: every persistent volume has a `SCANTOR_*_DATA` variable (default the volume name, or a host
  path): compose mounts use it as the source (`lint-compose`), the orchestrator binds `scantor-workspaces` and
  `scantor-editor-home` to the path ([docs/deployment.md](docs/deployment.md) §5.1). A new data volume gets one too.
- **One `<Dockerfile>.dockerignore` per image** outside the root (`orchestrator/`, `editor/`,
  `connectors/<base>/`); the root `.dockerignore` serves only the root `Dockerfile`. All images are
  defined in `docker-bake.hcl`.
- **Nitro plugin numbering** in `orchestrator/server/plugins/`: `00.boot` (foundation boot steps),
  `10.components`, `20`–`89` domain plugins that only register (no I/O at load), `99.start`.
- **No version numbers in files**: builds inject them; dependency pins live in
  [docs/development.md](docs/development.md) §11 and change in the same commit as a bump.
- **Commits**: Conventional Commits with an emoji, `<type>(<scope>): <emoji> <description>`
  (`feat` ✨, `fix` 🐛, `docs` 📝, `style` 🎨, `refactor` ♻️, `perf` ⚡️, `test` ✅, `build` 🏗️, `ci` 👷,
  `chore` 🧹, `revert` ⏪), imperative and lowercase, scopes from [docs/development.md](docs/development.md)
  §12. Commits by an AI agent end with a `Co-authored-by: <agent> <noreply@…>` trailer. Separate tasks,
  separate commits.

## Documentation

Read the doc of the area you touch before changing it. On conflicts the backbone (architecture, data
model, api) wins and the other doc is fixed.

| Doc | Read it when |
|---|---|
| [docs/architecture.md](docs/architecture.md) | always first: glossary, components, containers, networks, flows, key decisions |
| [docs/data-model.md](docs/data-model.md) | touching MongoDB collections, indexes, state machines or the S3 layout |
| [docs/api.md](docs/api.md) | adding or changing a REST route, representation, error code or the node/runtime APIs |
| [docs/auth.md](docs/auth.md) | sessions, API keys, principals, scopes, ownership helpers, machine credentials |
| [docs/security.md](docs/security.md) | anything security-relevant: threat model, mitigation ids, the authorization matrix |
| [docs/tasks.md](docs/tasks.md) | task folders, manifest, connector APIs, schemas, Dockerfile policy, task pipeline, test runs, scaffolds |
| [docs/scripts.md](docs/scripts.md) | scripts and script runs: folder and manifest, build, run lifecycle and adoption, the script runtime API, the Python SDK, logs, outputs, GC and delete cascades |
| [docs/protocol.md](docs/protocol.md) | the runtime ↔ connector protocol and the conformance harness |
| [docs/runtime.md](docs/runtime.md) | the injected runtime: modes, bootstrap, AMQP, process pool, retries, uploads, local mode |
| [docs/templates.md](docs/templates.md) | template internals: resolve, estimate, streaming, data sources |
| [docs/queue.md](docs/queue.md) | RabbitMQ topology, message formats, the ingestor, recount, completion, stall detection |
| [docs/nodes.md](docs/nodes.md) | the node daemon, worker container spec, the node resolver (§6.11), daemon overrides (§6.12), node metrics and the metrics helper (§6.13), placement, egress rules, node security |
| [docs/editor.md](docs/editor.md) | the browser editor, its origin and proxy, workspace helpers, git import |
| [docs/mcp.md](docs/mcp.md) | the MCP server: OAuth, tool generation and curation, untrusted data, guides |
| [docs/ui.md](docs/ui.md) | UI pages, components, forms, polling, CSP |
| [docs/deployment.md](docs/deployment.md) | compose services, Traefik, Cloudflare Tunnel, secrets, production setup, backups, metrics, maintenance |
| [docs/development.md](docs/development.md) | dev environment, recipes, code organization, change checklists, versions, releases |
| [docs/testing.md](docs/testing.md) | test layers, the dockerized suite, fixtures, FEATURES.md, static checks, CI |
| [docs/guide/README.md](docs/guide/README.md) | index of the user guides |
| [docs/guide/authoring-python.md](docs/guide/authoring-python.md), [-typescript](docs/guide/authoring-typescript.md), [-javascript](docs/guide/authoring-javascript.md), [-go](docs/guide/authoring-go.md) | the user-facing task API per language (one per row of `languages.json`) |
| [docs/guide/templates.md](docs/guide/templates.md), [docs/guide/manifest.md](docs/guide/manifest.md) | user view of templates and `scantor.yaml` |
| [docs/guide/scripts.md](docs/guide/scripts.md) | user view of scripts: `scantor-script.yaml`, the `scantor.script` API, limits, web UI, CLI and MCP |
| [docs/guide/errors-and-retries.md](docs/guide/errors-and-retries.md) | user view of errors, retries, conditions and error codes |
| [docs/guide/cli.md](docs/guide/cli.md) | generated CLI reference (`just docs`; never edit by hand) |
| [docs/guide/mcp.md](docs/guide/mcp.md) | connecting agents; its marked section is the MCP server instructions (≤ 8 KiB) |
| [docs/guide/remote-nodes.md](docs/guide/remote-nodes.md) | operator view of remote nodes |
| [docs/guide/bundles.md](docs/guide/bundles.md) | user view of bundles: creating one, then loading and running it with only Docker (flags, uploads, settings, results directory, exit codes, hardening) |
| [docs/guide/exports.md](docs/guide/exports.md) | the user view of exports: JSON Lines, CSV and parquet, the export tables and how config and result columns are typed, the export manifest, downloading with wget, aria2c or `scantor exports download`, resuming and verifying, reading with DuckDB, Polars or pandas, export links and their secrecy, the tunnel, limits |
| [docs/guide/responsible-scanning.md](docs/guide/responsible-scanning.md) | the user view of the disclaimer page, opt-out requests and enforcement: setting up the page, reviewing requests, the opt-out list and its bounds, strict and best-effort enforcement, what is not covered, the disclaimer URL in task code |

## When you change X, update Y

- **User-visible behaviour** (feature, CLI, UI, setup) → `README.md` and the affected `docs/guide/*.md`.
- **Structure, component, convention or design decision** → this file and the affected `docs/*.md`, in
  the same commit.
- **Behaviour** → `tests/FEATURES.md` lines, tagged tests (`@<AREA>-<NNN>`, e.g. `@SCAN-012`) and `just test-index`.
- **Environment variable** → `.env.example` first (section, default, description, how to obtain a
  secret), then the single config loader, then compose passthrough ([docs/development.md](docs/development.md) §9.5).
- **CLI command or flag, example task included in a guide** → `just docs` (`--check` runs in CI).
- **API route** → [docs/api.md](docs/api.md), a factory in `tests/authz/requests.ts`; if `x-mcp`, also
  [docs/mcp.md](docs/mcp.md), `tests/mcp/tools.spec.ts`, the instructions in `docs/guide/mcp.md` and
  `skills/` (the drift test checks every tool and command they name).
- **Example task** → its entry in `tests/e2e/examples.ts`. **Language or template** → the checklists in
  [docs/development.md](docs/development.md) §9.2 and §9.3.
- **Script SDK, script runtime API or the `files-report` fixture** → [docs/scripts.md](docs/scripts.md),
  `docs/guide/scripts.md` and `scaffolds/python-script/`. The guide's `<!-- scantor:excerpt -->` blocks
  must stay lines of the fixture files, and every public `ScriptContext` member, `Analysis` file helper
  and `ctx.map` keyword must appear in it (`connectors/python/tests/test_script_guide.py`).
- **Overridable daemon setting** (a new key, a changed bound) → `schemas/daemon-overrides.json` first (Go
  `internal/node` and TS `shared/schemas/nodes.ts` read and test against it), then `.env.example` and
  [docs/nodes.md](docs/nodes.md) §2 and §6.12.2; the key joins the `SCANTOR_NODE_OVERRIDES` vocabulary.
- **Event type, level or data of a notifying event** → the trigger matchers in
  `orchestrator/server/services/notifications/triggers.ts`, the trigger catalog
  `orchestrator/shared/utils/notifications.ts` and the trigger table of [docs/api.md](docs/api.md) §4.3.
- **A document kind that belongs to a space** (new collection or derived document) → `spaceId`/`groupId` written
  on every insert (copied from its parent; a move can run between that read and the insert, so the insert follows the
  parent afterwards, `followTaskSpace` or `followScanSpace`, or re-checks it like script runs), the move cascade of its
  parent (`services/{tasks,scripts,scans}/move.ts`),
  the personal-space step of the user purge, `groupUsage` (`services/groups`) when it must block a group's deletion,
  and [docs/data-model.md](docs/data-model.md).
- **Opt-out target syntax or bounds** → `orchestrator/shared/utils/opt-out-targets.ts` only: the opt-out form, the
  admin API, the UI, the CLI (which sends raw strings) and MCP all parse targets through it, so every channel keeps
  the same bounds; then the bounds table of [docs/data-model.md](docs/data-model.md) §8 and
  `docs/guide/responsible-scanning.md`.
- **Export columns, the column mapping or the export manifest** → the golden corpus of `internal/exporttables`
  (`testdata/plan/`, `-update`), `schemas/export-writer.schema.json` and `schemas/export-manifest.schema.json` (their
  shared `$defs` stay identical), [docs/data-model.md](docs/data-model.md) §4.14.1–§4.14.3, `docs/guide/exports.md`,
  and a `formatVersion` bump when it breaks readers ([docs/development.md](docs/development.md) §9.6).
- **Something that must end when a user loses a group** (removal or group deletion) → a membership hook
  (`registerGroupMembershipHook`, `server/utils/groups.ts`) registered from the area's plugin, plus a sweep as a
  backstop (the editor has both).

## Gotchas

- Go changes reach the dev stack only through `just up` (bake rebuilds `scantor:dev`, the dev orchestrator image and the editor); host-built binaries are never mounted.
- A native CLI against the dev stack's local images needs `SCANTOR_IMAGE_PREFIX=` (empty) and `SCANTOR_IMAGE_TAG=dev`; otherwise it references GHCR base images.
- Nitro hot reload follows inodes: tools that replace files (the Edit/Write tools, `sed -i`) leave `nuxt dev` on the old server code without a log line. `touch` another server file to trigger the rebuild.
- `nuxt typecheck` (and `npm run typecheck`) rewrites `orchestrator/.nuxt`, which the dev orchestrator mounts, so `nuxt dev` does a full reload. It does not type-check the vitest files in `orchestrator/test/`.
- `nuxt dev` blocks unknown Host headers with 403 "Blocked request": new hostnames must go into `vite.server.allowedHosts` in `nuxt.config.ts` (it adds the hosts of `SCANTOR_INTERNAL_URL`, `SCANTOR_PUBLIC_URL` and `SCANTOR_TUNNEL_URL`).
- The tunnel's route targets `http://orchestrator:3000`, never Traefik: a tunnel request is recognised by its socket peer (`cloudflared`, only at an address on a network the orchestrator is attached to) and the tunnel `Host` together, and Traefik's entrypoints overwrite `X-Forwarded-For`; one mark without the other gets 421 from `00.request`. Through the tunnel `01.tunnel` answers 404 for `/api/node`, `/api/runtime`, `/api/script-runtime`, `/api/tools`, `/api/registry`, `/api/editor` and `/dl` (the export links, with the fixed message `no download at this link`).
- `cloudflared` joins only the network `scantor-tunnel`, which no service but the orchestrator joins (`lint-compose`): its routes live in the Cloudflare account, out of scantor's sight, so the network is what keeps a stray route away from the data stores and admin GUIs. A test container with the alias `cloudflared` on `scantor-sandbox` takes the name over from the test stack's stand-in (Docker's DNS answers from the first network that has it), so only the serial chaos project impersonates it.
- The orchestrator learns the compose profiles only from `COMPOSE_PROFILES` (`.env` or the shell): the startup guard and the "cloudflare-tunnel profile needs `SCANTOR_TUNNEL_URL`" check cannot see `docker compose --profile`.
- Under `nuxt dev` the socket has no peer address, so tunnel classification falls back to the `Host` alone and is only advisory; verify tunnel behaviour against the test stack.
- better-auth runs one instance per origin: pick it per request with `useAuth(requestOriginOf(event))` (bare `useAuth()` is the public one), never call one instance's `auth.api.*` from another's hook, and remember that issuer, MCP resource, CSRF origin, session cookie and passkey rpID are per origin (the in-memory rate limits are shared: better-auth keeps its memory store at module level, keyed `<ip>|<path>`). `server/utils/tunnel.ts` must not import `server/utils/auth.ts` (vitest mocks it).
- Cloudflare answers 524 when no response starts within its 125 s Proxy Read Timeout and refuses bodies above 100 MB (413): `wait` through the tunnel is clamped to 90 s, and presigned S3 downloads, the editor and the admin tools are unavailable there (`features.downloads`, `features.editor` false; `scantor dev run --remote` skips its file downloads there).
- better-auth skips its own origin check under `NODE_ENV=test` or `TEST`; `buildAuth` sets `advanced.disableOriginCheck: false`, so the vitest instances check origins like production. Boot step 3 builds the per-origin instances one after another (concurrent builds seed the `oauthResource` rows twice) and links stored OAuth clients to every origin's `/mcp`.
- Nitro serves public assets (`/_nuxt/*`) before any server middleware: headers every response needs belong in the `request` hook (`server/plugins/security-headers.ts`), not in middleware or `routeRules`.
- Import ajv as `ajv/dist/2020.js`: ajv has no exports map, and the production build fails with `ERR_MODULE_NOT_FOUND` while `nuxt dev` works.
- MCP tool calls reach the REST routes through the private loopback listener (`server/utils/loopback.ts`) with single-use capabilities; never route them to port 3000 or `localFetch`.
- Components stop at SIGTERM, while Nitro still drains the open requests (`99.start.ts`): a request that waits (long-poll, `wait`) must also end on `shutdownSignal()` (`server/utils/boot.ts`), or it holds the drain inside the 30 s stop grace; a loop that judges silence (node offline detection) must not run once the signal aborted.
- The task pipeline prunes the host's whole BuildKit cache to `SCANTOR_BUILD_CACHE_MAX_BYTES`; the dev compose sets 0 and a native CLI prunes only when it is set. Never set it on a shared dev machine.
- Script-run containers join only `scantor-scripts` (`internal: true`; besides them only the orchestrator and rustfs are attached, reachable by their service names): no internet, RabbitMQ, workers or editors at run time. Script builds still reach the internet through BuildKit's build network, so `pip install` works in the `Dockerfile` but not in the running script.
- `/api/script-runtime/*` accepts only requests whose socket peer lies in a `scantor-scripts` subnet and that did not pass a trusted proxy (403 before any token lookup). Under `nuxt dev` the socket has no peer address, so the dev stack falls back to a single-entry `X-Forwarded-For` and the check is only advisory; verify the restriction against the test stack.
- Script images (`scripts/<scriptId>:<packSha256>`) exist only in the master's Docker and are never pushed. A script-run job detaches on SIGTERM and adopts its `scantor-s-<runId>` container on the next claim, so restarting the orchestrator does not stop runs; the scripts GC removes orphan containers and old images.
- `docs/guide/scripts.md` quotes the fixture script with `<!-- scantor:excerpt -->` blocks checked by the Python suite, not with `scantor:include`: the drift test accepts includes only from `tasks/`.
- The dev built-in node allows only `SCANTOR_BUILTIN_NODE_MAX_WORKERS` workers (a scheduler counts), and placement reserves `cpus × processes`; parallel scans wait with `workersPending`.
- Bundles are single-architecture: the bundle step (`scantor task bundle`) bakes the master daemon's native runtime binary and fails with a `platform` error when the revision image or the daemon has another architecture. The runtime is baked into a bundle (D24), so a runtime fix reaches recipients only through a recreated bundle (a create rebuilds when `scantorVersion` differs).
- `scantor-bundle/<uuid>:src|build` image tags on the master are temporary: the bundle step removes them, and the tasks GC removes leftovers of a stopped step. The public name `localhost/scantor/<task>:<n>` exists only inside the archive (rewritten in the `docker save` stream) and is never tagged on the master.
- Hint counters only increase (progress can briefly exceed 100 % after a cancel); the recount is authoritative. Do not "fix" the hints.
- Serving `getNodeOverview` or `getNodeMetrics` turns the live interval on for 60 s: every node, the test stack's included, then gets the live interval (`SCANTOR_NODE_LIVE_STATUS_INTERVAL`, when shorter) as `nextStatusMs` instead of the status interval, so a test must not expect the status interval while anything may read node metrics. That watch and the worker metrics are state of the `api` process (`services/nodes/live.ts`, `worker-metrics.ts`), empty after a restart; the node metrics history is the TTL collection `nodeMetrics`, and `Node.metrics` is top level because a hello replaces `info`.
- Push notifications see only events written through `writeEvent`/`writeEvents` (`services/scans/events.ts`) or `recordEvents` (`services/nodes/events.ts`), which hand them to the event sinks (`server/utils/event-sinks.ts`); a direct `events` insert notifies nobody. A sink's `accept` runs inline in the writer, so keep it synchronous and free of I/O.
- A job handler that has to wait (a settle delay) throws `JobDeferredError` (`server/utils/jobs.ts`) instead of sleeping: a sleeping handler holds one of its kind's few slots, and every other job of that kind queues behind it.
- A scan queue's `x-max-length` counts delayed messages, and a full queue refuses future-dated publishes too (RabbitMQ 4.4): the scheduler keeps at most half of the queue so retries fit, and a runner holds a refused retry ([docs/runtime.md](docs/runtime.md) §11.4, §8.11). Do not let another publisher fill a scan queue to its limit.
- API `wait` is integer seconds (`?wait=60`); MCP clamps it to 50.
- Orchestrator integration tests share one RabbitMQ and the broker test sweeps unknown `scan-*` users, so the files run serially.
- Docker Desktop: containers cannot reach ports published on the VM's loopback even with `--network host` (some Go integration tests run only on Linux/CI); macOS AirPlay also holds port 5000, so check the registry at `127.0.0.1:5000`.
- `scantor-egress` has inter-container traffic disabled: containers on it cannot reach each other (no test servers there).
- A remote node against the dev stack needs the public endpoints on `host.docker.internal`, a DinD with `--dns` and `--insecure-registry` ([docs/development.md](docs/development.md) §5); restore `.env` afterwards.
- The node resolver (`scantor-dns-*`, kind `resolver`) outlives its daemon like workers: `just down` and `docker compose down` leave it running, a restarted daemon adopts or replaces it, and only `just prune`, the test runner's cleanup or `docker rm -f $(docker ps -aq --filter label=scantor.kind=resolver)` remove it. A stale one on a gateway shows as `foreignResolver`.
- The node resolver must bind port 53 of the worker network's gateway (Docker's `Dns` has no port): a host DNS server on `0.0.0.0:53` gives `bindInUse`, a host firewall that drops bridge → gateway :53 gives `unreachable`, and outbound DNS that is blocked gives `degraded`; in each case new workers fall back to Docker's DNS.
- Rootless Docker with RootlessKit `--detach-netns` (the current default of `dockerd-rootless.sh`) puts host-network containers outside the namespace of the bridges, so the node resolver cannot bind (`bindUnavailable`); `DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false` in the user's `docker.service` fixes it.
- The node resolver trusts exactly the servers of the node's environment (`trustedServers` = `SCANTOR_NODE_DNS_UPSTREAMS` and `_ROOT_SERVERS`, whatever their address); a daemon-override server in a private or special-purpose range (`resolver.AlwaysRefused`) is refused by the API (400), the UI, the CLI and the daemon, whose copies of the range list are drift-tested (`test/shared/dns-servers.test.ts`). Without a usable host nameserver, local names go to the mode's servers.
- The node resolver's answer cache counts estimated memory, not wire bytes (`SCANTOR_NODE_DNS_CACHE_SIZE` holds fewer answers than its byte count suggests: one A answer counts about 512 bytes), and in iterative mode zdns' delegation cache is sized from it; replies of the iterative route are trimmed before zdns parses them. Its reuseport hand-over (`internal/resolver/handover.go`) assumes at most two resolvers per address.
- The test stack's node resolvers forward to the runner's dnsmasq (`SCANTOR_NODE_DNS_UPSTREAMS=172.17.0.1` in `stack.env`, also passed to `remote-1` and throwaway DinD daemons) so `*.scantor.localhost` keeps resolving; global setup waits for `info.resolver.state` `ready` on `builtin` and `remote-1`. The fixtures server's fake DNS (`172.17.0.1:1053`) never refers, so referrals are tested only in `internal/resolver` unit tests.
- The node metrics see the host from inside containers (D31, [docs/nodes.md](docs/nodes.md) §6.13.4): CPU, memory and load come from the daemon's `/proc`, which is not namespaced, so DinD nodes (the test stack's built-in node in the runner and `remote-1`) both report the whole CI host, an LXC guest reports the physical host while `info.memoryBytes` (Docker's `/info`) shows LXCFS's value, and Docker Desktop reports its VM; the network comes from the metrics helper's host network namespace (rootless without `--detach-netns`: RootlessKit's, which carries only the engine's containers); rootless engines report worker CPU only with the `cpu` controller delegated. Tests assert shapes and ranges, never values. Unlike the node resolver, the metrics helper never outlives its daemon: SIGTERM removes it.
- Group memberships (`principal.groupIds`) are read fresh in `10.auth` for every user request (a failed read is 503), never from the 30 s user cache or an MCP capability snapshot, so a removal applies to the next request; a user's own `canRunPrivileged` and `maxWorkers` still come through that cache (`spacePolicy`, `server/utils/spaces.ts`), a group's are read fresh. Open long-polls and SSE streams may serve an ex-member until they end.
- A bare task or script name is always the caller's personal space, also for admins (they address other spaces by id or `<group>/<name>`); a move with `group: null` lands in the mover's own personal space; nobody, admins included, starts a scan on another user's personal revision (404).
- A qualified name is one path segment: `team-a/echo` travels as `team-a%2Fecho` (Go `url.PathEscape`), so a proxy in front of scantor must pass `%2F` unchanged (Traefik v3.7 does; the Go client adds a hint to a non-scantor 400/404 on such a path). The web UI never sends `%2F`: it resolves qualified names with `listTasks?group=&q=` and then works by id.
- Group workspaces are the subpath `groups/<groupId>` of `scantor-workspaces` (a personal one stays `<userId>`; a group has no editor home). `services/helpers/space.ts` is the only TS mapping from a document to its workspace (`helperTarget(doc, actorId)`, `ensureSpaceDirs(space)` replaced `ensureUserDirs`); helper locks and the init cache are keyed by space, helper slots by the acting user. `init`/`purge --group` touch only the workspaces volume, and `purge --user` never touches `groups/`.
- A running editor keeps the group mounts of its start, because bind mounts outlive memberships: joining a group needs an editor restart (`getEditor.restartRequired`; opening a group folder that is not mounted is 409 with `details.restartRequired`), while removal from a group or the group's deletion stops the editor synchronously through the `editor` membership hook (stop reason `groupsChanged`), with the reaper as backstop. The `/home/coder/groups` tmpfs must stay root-owned (mode 0755), so the user cannot create files or symlinks between the group mounts.
- Task and script moves rename the folder with the hidden helper `scantor workspace move`, which mounts the whole `scantor-workspaces` volume (a rename across two subpath mounts fails with `EXDEV`) under both spaces' exclusive locks taken in sorted order. Only refusals that prove the folder did not move (409, 413, 422, 429) roll a move back; a crash or a folder move with an unknown outcome (a helper timeout) leaves the `moving` marker, and the task or script answers 409 until the tasks GC or the scripts GC takes the stale marker over (renewing `moving.at`) and finishes or rolls the move back (after `SCANTOR_HELPER_TIMEOUT` plus a margin). A scan move cascades only to documents still outside the target, so repeating it (a no-op) finishes an interrupted cascade.
- Schema version 2 (migration `spaces`, `server/utils/mongo.ts`) backfills `spaceId`/`groupId` and drops the per-user unique indexes. There is no downgrade: an older build recreates the unique `{userId, name}` indexes, which a user's personal and group task of the same name violate, and an older component still running writes documents without space fields, which nothing backfills, so upgrade every component together.
- The disclaimer listener (container port 3002, `server/services/disclaimer/`) runs only while `SCANTOR_DISCLAIMER_URL` is set (Traefik's `disclaimer.` router answers 502 otherwise) and answers only the disclaimer **host name** (port ignored, 421 for any other); the dashboard listener answers 421 for that host name (`00.request`). So the disclaimer host name must differ from every other host name of the master, which the config refuses otherwise: in development use `http://disclaimer.localhost:3002`, never a `localhost` URL.
- With `SCANTOR_DISCLAIMER_URL` but no `SCANTOR_TUNNEL_URL`, every request on :3000 from `cloudflared` (or from any peer in a `scantor-tunnel` subnet) is 421: a tunnel route for the disclaimer host must target `http://orchestrator:3002`, and cloudflared is a trusted proxy whenever either URL is set.
- The opt-out table `inet scantor_optout` is installed by the netpol helper (`scantor node netpol-apply`, one JSON document on stdin; it replaced `egress-apply --deny`) on the worker bridges: `scantor-workers` on remote nodes, `scantor-sandbox` and `scantor-egress` on the built-in node, so editors and test runs are covered too. Under rootless Docker with RootlessKit `--detach-netns` the helper sees no bridge (`bridgeNotFound`), the same cause and fix as the node resolver's `bindUnavailable`.
- `SCANTOR_OPT_OUT_ENFORCEMENT=strict` stops placements (`optOutNotApplied`), every worker start of the daemon (create, restart after an exit, start of a created container) and test runs (deferred up to 120 s and checked again before the container starts, then a `platform` error; only an `online` built-in node with a report from this orchestrator process's lifetime counts) while a node does not apply the blocklist's `requiredRevision`; only growing address coverage advances it, so removals and domain-only changes never gate. A node with a failed table therefore halts new work on it in strict mode, and a worker that crashes there stays down until it enforces again.
- A restarted node daemon keeps the opt-out table and its resolver's domains until its first assignments response (`optOutMode: keep`); only an explicit `optOut: null` in assignments removes the table, a missing key (an older orchestrator) keeps it.
- The orchestrator's `scantor` network attachment has `gw_priority: 1` in both compose files (`lint-compose`): its default route must never use `scantor-sandbox`, whose bridge carries the opt-out table on the built-in node, or its own outbound traffic (the refresh's DNS and RIPEstat, ntfy) would be filtered like a worker's.
- The disclaimer page and the blocklist are master-wide singletons in the test suite: global setup publishes one page with the form, specs that add address coverage run in the serial `optouts` project, every cross-process lock of the helpers goes through `tests/helpers/file-lock.ts` (heartbeat, token, takeover of a dead or stale holder), and `tests/docker/stack.env` raises `SCANTOR_OPT_OUT_SUBMISSION_LIMIT` because every spec submits from one client address (the real limit is tested on a throwaway orchestrator).
- The node canvas (vue-flow 1.x, `app/components/NodeCanvas.vue`): its `@vue-flow/core/dist/style.css` is unlayered, so it beats Tailwind's utilities for the properties it sets: the layout of `.vue-flow`, `__node` and `__panel` (position, overflow, cursor, pointer events; wrap a card's content instead of restyling the node wrapper) and the edges' stroke and label background, which the edges' inline styles override. The minimap's node and mask colors are SVG attributes, which need the `.node-canvas` rules of `main.css`; custom properties in SVG attributes are unreliable (patterns use `currentColor`). vue-flow sets `pointer-events: none` on a node that is neither draggable nor selectable (the built-in node's card sets it back), and no computed that feeds `:nodes` may depend on an object rebuilt from the measured node sizes: every `setNodes` recomputes it, and the nodes again, without end.
- `/admin/nodes` opens the node canvas; specs of the table use `?view=table`. A card outside the canvas's viewport is clipped, not scrolled into view, so a Playwright click on it misses (and focusing it scrolls vue-flow's container): a spec that clicks in a card first stores a canvas that draws that card alone at the top left (`openCard` in `tests/ui/admin-node-canvas.spec.ts`, UI preference `nodeCanvas` written by an init script). An unavailable icon button of a card is `aria-disabled` (still focusable, its name and tooltip add the reason, so match it by its canonical prefix), which Playwright's `toBeDisabled` counts as disabled.
- `/dl/*` (export links) is a method-less Nitro route (`server/routes/dl/[...path].ts`; a `.get.ts` would let HEAD and POST fall through to Nuxt's page handler with 200 HTML) outside `/api`: no principal, no `defineRouteMeta`, so it is in neither the OpenAPI document, the operation registry, MCP nor the authorization matrix, and its tests are written by hand (`test/services/exports/link-route.test.ts`, `tests/security/export-links.spec.ts`). It verifies every MAC before any database read, answers 404 through the tunnel (`01.tunnel`), and its access lines are debug for successes and 429s (millions of file requests) and info for 404 and 410, with `exportId` and `linkUserId` and the token redacted (`sdl_***`). Paths with dot segments never reach it: `01.path` answers them 400.
- The export writer (`scantor exports write-parquet`, `services/exports/writer.ts`) gets an environment of only `PATH`, `HOME`, `GOMEMLIMIT` and `GOMAXPROCS`: never `SCANTOR_SECRET`, credentials or a derived key (it neither signs nor links), and only masked rows (`parquetRow`). File seals are minted in Node, the lists are written in Node.
- wget saves a remote `-i` list into the download tree (`index.txt`), so `SHA256SUMS` deliberately excludes `index.*`, and download lists stay relative and secret-free: the export link reaches wget through `-B` and aria2c through `sed` at run time, so revoking or reissuing links never rewrites a list and a downloaded tree never holds a working link.
- `/dl` allows 60 failed requests (404, 410) a minute per client network, before it checks anything else, and the test suite reaches it from one network: a spec provokes only the failures it asserts and requests `/dl` through `dlRequest`, `fetchExportObject` or `presignedExportUrl` (`tests/helpers/parquet.ts`), which wait out a 429 once.
- Parquet export jobs take a writer slot with `useExportWriterSlots().tryAcquire(exportId, jobId)` (`ExportWriterSlots`, `services/exports/writer-slots.ts`) and throw `JobDeferredError` without one (never wait inside the `export` job kind, whose jobs JSON Lines and CSV exports share): refused exports queue FIFO, a release wakes the job at the head, and the parts of different exports interleave; a part commits with a `$size`-guarded `$push` and its objects carry a per-write `writeId`, so a zombie handler can neither overwrite nor commit a part, and finalize checks the lease (`ctx.setProgress`) before each final object.
