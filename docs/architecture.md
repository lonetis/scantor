# Architecture

This document is the top-level contract for scantor: what the platform is, the exact meaning of every
term, which component owns which responsibility, how the pieces are deployed and isolated, and how data
and control flow through the system for every user-visible operation. Every other internal document
refines one area of this one: [data model](data-model.md), [REST API](api.md), [tasks](tasks.md),
[connector protocol](protocol.md), [templates](templates.md), [runtime](runtime.md), [queue](queue.md),
[scripts](scripts.md), [auth](auth.md), [MCP](mcp.md), [security](security.md), [nodes](nodes.md), [deployment](deployment.md),
[editor](editor.md), [UI](ui.md), [testing](testing.md) and [development](development.md). When two
documents disagree, the backbone ([architecture](architecture.md), [data model](data-model.md),
[api](api.md)) wins and the other document must be fixed.

## 1. Vision and principles

scantor runs user-defined scanning **tasks** at large scale on many machines, including machines behind
firewalls that can only make outbound connections. A task is a folder of code in any supported language,
built into its own Docker image. Users author tasks in a browser editor, locally with the CLI, or through
an LLM agent over MCP; they test them, publish immutable **revisions**, start **scans** that fan out into
millions of **analyses**, and inspect, query and export the typed **results** through the web UI, the
CLI, the REST API or MCP. **Scripts** evaluate the results and files of the scans of one space on the master in
one container per run (§11.7, [scripts](scripts.md)). **Bundles** let a revision run outside the platform with only
Docker (§11.8). Every task, script, scan, upload and git credential lives in a **space**: its creator's personal
space, or the space of an admin-managed **group** whose members share it (§2.7, §11.10, D28). A master can publish
one **disclaimer page** that tells the operators of scanned hosts who scans them and takes their **opt-out
requests**; approved **opt-outs** are enforced on every node (§2.8, §11.11, D29, D30).

Principles (in priority order when they conflict):

1. **Robust and secure where it is cheap and central; simple everywhere else.** Central rules (one label
   function, one Dockerfile policy, one query allowlist, typed principals, guarded upserts) instead of
   scattered checks.
2. **Reuse existing software** (RabbitMQ, MongoDB, RustFS, CNCF registry, Traefik, code-server,
   better-auth) instead of re-implementing it.
3. **Implement each concern once.** The Go binary is the only implementation of everything that touches
   a task folder, a worker container or a node; templates are implemented once in Go; error handling
   lives once in the runtime.
4. **Level-triggered, idempotent control.** API handlers record intent; a reconciler converges
   infrastructure to that intent; every consumer of a message tolerates duplicates.
5. **Configuration exclusively through environment variables**, documented only in `.env.example`. Two
   exceptions exist: daemon overrides (D27), admin-set values for one running node daemon instance, never persisted
   on the node; and admin-managed instance data (D29), the disclaimer content and the opt-out list, which admins
   change through the API and which live in MongoDB.
6. **Extensibility without speculation.** Data models, wire formats and interfaces leave room for the
   items in each document's "Future extensions" section without implementing them.

## 2. Glossary

Use these terms exactly, in code, API, UI and docs. The "Not" column lists words that must not be used for
the concept; a docs/UI string test enforces a curated subset of them ([testing](testing.md)).

### 2.1 Platform and deployment

| Term | Definition | Not |
|---|---|---|
| **master** | The central deployment reachable by users and nodes: orchestrator, MongoDB, RabbitMQ, RustFS, registry, mongo-express, optional Traefik, optional tunnel (`cloudflared`), and the built-in node. | control plane, head node |
| **orchestrator** | The Nuxt 4 application on the master (image `scantor-orchestrator`). It serves the web UI, the REST API (`/api/*`), the MCP endpoint (`/mcp`) and the editor origin, and runs the ingestor, reconciler, jobs runner and the other internal components of §4.1. | backend, brain |
| **node** | A machine that contributes compute by running a node daemon. Identified by a node record and authenticated by a node token. | agent, runner, worker machine |
| **built-in node** | The node that runs on the master itself, created automatically, with the `internal` endpoint profile. Its node token is derived from `SCANTOR_SECRET`. | local node |
| **remote node** | Any node other than the built-in node. Uses the `public` endpoint profile and connects outbound only. | external node |
| **node daemon** | The process `scantor node` on a node. It long-polls its desired worker set and its daemon overrides, reconciles local Docker containers to match, runs the node resolver and the metrics helper, and reports status with the node metrics. | agent |
| **node resolver** | The DNS server of a node: one container `scantor-dns-<nodeId>-<hash12>` (kind `resolver`) that the node daemon runs from its own image on the host network, bound to port 53 of the worker network's gateway. It answers every name the node's workers look up, with a cache, through the zdns library: recursively through upstream servers or iteratively from the root servers ([nodes](nodes.md) §6.11). Say "upstream servers" for the servers of recursive mode, "root servers" for those of iterative mode and "host nameservers" for the servers of the resolver container's `/etc/resolv.conf`. | DNS proxy, zdns server |
| **node metrics** | What a node daemon measures about its host (CPU, memory, load, disk, network) and its workers (CPU, memory, network, processes) and sends with each status (`metrics`, `workerMetrics`, [nodes](nodes.md) §6.13, D31). | telemetry, stats (as a name), monitoring data |
| **metrics helper** | The container `scantor-metrics-<nodeId>` (kind `metrics`) that a node daemon runs from its own image on the host network (`scantor node metrics serve`, user 65534, no capability, mount or port) to read the interface counters of the host network namespace for the node metrics; the daemon reads its samples from its log and removes it when it stops ([nodes](nodes.md) §6.13.2). | exporter, node_exporter, sidecar, agent |
| **daemon configuration** | The configuration a node daemon runs with: its environment variables (or their defaults) with any daemon overrides applied. The daemon reports it; secrets are never part of it ([nodes](nodes.md) §6.12). | node settings, runtime config, effective configuration |
| **daemon override** | An admin-set value that replaces one value of the daemon configuration in the running daemon instance until that instance stops (D27). The persistent `maxWorkers` of a node record is the **admin worker limit**, never an override. | runtime override, hot config |
| **live interval** | The shorter status interval the master asks every node for while an admin watches node metrics: for 60 s after `getNodeOverview` or `getNodeMetrics` was served, status responses answer `nextStatusMs` with the smaller of `SCANTOR_NODE_LIVE_STATUS_INTERVAL` and `SCANTOR_NODE_STATUS_INTERVAL` ([nodes](nodes.md) §7.2). | fast mode, realtime |
| **node canvas** | The graphical view of `/admin/nodes` (the default; `?view=table` shows the table): the master with the built-in node and the workers waiting for placement, every remote node with its node metrics, workers and scans, and an edge from the master to each remote node, from one poll of `getNodeOverview`; its cards carry the controls of their node (cordon, edit, daemon overrides, token, delete) and the node allocations of its scans ([ui](ui.md) §5.15). | topology, map, graph, diagram |
| **node token** | The secret a node daemon authenticates with: `snt_` + 32 random bytes (base64url), stored only as SHA-256. Shown once; rotatable and revocable by admins. | node key |
| **node pool** | A string label on a node (default `shared`) that scans select with `settings.nodeSelector.pool`. | cluster, group |
| **endpoint profile** | Which set of URLs a node and its workers use to reach the master: `internal` (compose service names, built-in node) or `public` (public URLs, remote nodes). See §8. | |
| **assignment** | One entry of a node's desired worker set as returned by `GET /api/node/assignments`. | job, lease |
| **placement** | The deterministic function that maps desired workers to nodes (hard filters, then stable spread). | scheduling (reserved for `schedule`) |
| **node allocation** | An admin-set number of a scan's runners that placement keeps on one node: they are placed only there and wait while the node cannot take them (`scans.nodeAllocations[].workers`, D32, [nodes](nodes.md) §12.9). The scan's other runners are its **floating** runners. | assignment (one entry of a node's desired set), pin, reservation, affinity |
| **scan node limit** | An admin-set maximum of a scan's runners on one node; 0 keeps them off it (`scans.nodeAllocations[].maxWorkers`, D32). | quota, cap (the per-space worker caps), override |
| **managed labels** | The Docker labels scantor sets at container creation on every container it creates; they override image labels with the same key ([security](security.md)). | |
| **tunnel** | The optional Cloudflare Tunnel of the master: the compose service `cloudflared` (profile `cloudflare-tunnel`) connects outbound to Cloudflare and forwards the requests for the tunnel URL straight to `orchestrator:3000`, never through Traefik, and, with a second route, the requests for the disclaimer URL's host to `orchestrator:3002`. Only the dashboard, the REST API, `/mcp` and the disclaimer page are reachable through it (§11.9, §11.11). | ingress, external access, Cloudflare proxy |
| **tunnel URL** | `SCANTOR_TUNNEL_URL`: the https origin served through the tunnel, a second origin of the dashboard listener. `SCANTOR_PUBLIC_URL` stays the canonical origin; the editor, S3, the registry, AMQP, nodes and the links in logs and notifications keep their own variables and endpoint profiles (§8) and never use the tunnel URL. | external URL, external origin, public URL |
| **tunnel request** | A request on the dashboard listener whose socket peer is the `cloudflared` service **and** whose `Host` is the host of the tunnel URL. A request with only one of the two is refused with 421 ([auth](auth.md) §4.5). | |

### 2.2 Tasks and authoring

| Term | Definition | Not |
|---|---|---|
| **task** | A folder of one space (§2.7) with a strict structure: manifest `scantor.yaml`, a `Dockerfile` (`FROM ${SCANTOR_BASE}`), and an entry file that defines the config/result types and the `schedule`/`run` functions with the connector API. Extra files are allowed. Identified by a server id and a `name` slug unique per space; a group's task is addressed by its qualified name (`team-a/echo`). | job, plugin, module |
| **manifest** | The file `scantor.yaml` at the task root (`scantor: 1`, `name`, `language`, optional `description`, `entry`, `defaults`). Schema: `schemas/task-manifest.schema.json`. | config file |
| **language** | One row of `schemas/languages.json` (`python`, `typescript`, `javascript`, `go`): base image name, default entry, file extensions. The only language table in the platform. | runtime (reserved) |
| **base image** | `scantor-base-python`, `scantor-base-js` or `scantor-base-go`: language toolchain + connector + ENV contract. Contains **no** runtime. Every task Dockerfile starts `FROM ${SCANTOR_BASE}`. | runtime image |
| **connector** | The per-language library (`connectors/python`, `connectors/js` = npm `@scantor/connector` for TypeScript and JavaScript, `connectors/go`) that user code imports to define a task with strict types. It runs as connector processes and speaks the connector protocol. | SDK, binding |
| **connector protocol** | Newline-delimited JSON over fd 3 (runtime → connector) and fd 4 (connector → runtime), schema'd in `schemas/protocol/`, version negotiated in the `hello` → `welcome` → `ready` handshake ([protocol](protocol.md) §4). | |
| **scaffold** | A per-language starter (`scaffolds/<language>/`) that, combined with a template choice, generates a task folder that publishes unchanged. | boilerplate |
| **template** | A reusable schedule implementation with predefined ScanConfig and AnalysisConfig types (`single`, `list`, `range`, `repeat`, `tranco`, `crux`, `cidr`), implemented once in Go (`internal/templates/<name>`), canonical schema in `schemas/templates/<name>.json` ([templates](templates.md)). Connectors expose typed proxies. | scan template, preset |
| **workspace** | The area of one space on the master, in volume `scantor-workspaces`: subpath `<userId>` for a personal space, `groups/<groupId>` for a group space (the group workspace, §2.7). It holds one working-copy folder per task (`<taskName>/`) and per script (`.scripts/<scriptName>/`) of the space. The only input to revisions, test runs and script runs. | repo, sandbox |
| **workspace helper** | A throwaway container (scantor image) that runs one `scantor workspace …` operation on one space's workspace subpath on behalf of an acting user (`move` alone mounts the whole volume, §7). The orchestrator process never reads or writes workspace content itself. | |
| **editor** | A per-user `scantor-editor` container (code-server) that edits that user's personal workspace, and the group workspaces of the groups the user was a member of when it started, in the browser, served on its own origin by a dedicated orchestrator listener (container port 3001). | IDE container |
| **task revision** (**revision**) | An immutable, numbered (`echo@3`) snapshot of a task's workspace that passed static validation, was built into an image (referenced by digest), and was described (JSON Schemas, defaults, schedule kind). Scans pin a revision. | version, build, release |
| **draft image** | An unpublished image built from the current workspace for test runs (`tasks/<taskId>:draft-<packSha256>`), never pushed, garbage-collected after a retention period. | |
| **test run** | A platform-side execution of the current workspace in one container on the master with the runtime in local mode (schedule limited + run), returning results, errors, logs and files without publishing. | dry run |
| **pack** | The deterministic tar of a task folder produced by `scantor task pack` (sorted entries, zeroed mtimes and owners, `.dockerignore` semantics, hard excludes `.git/` and `.scantor/`), stored and transferred gzip-compressed (`snapshots/<taskId>/<packSha256>.tar.gz`; its size is `packBytes`). The **pack hash** (`packSha256`) is the SHA-256 of the **uncompressed** tar stream, so a different gzip implementation in another binary version never changes it ([tasks](tasks.md) §9.2). | |
| **task pipeline** | `scantor task pack \| check-static \| build \| bundle`: the single implementation of static validation, Dockerfile policy, image build, describe, check, push and the bundle image, used by the orchestrator, `scantor validate`, `scantor push` and `scantor dev run`. | |

### 2.3 Configuration and execution

| Term | Definition | Not |
|---|---|---|
| **task config** | The task's behaviour parameters. Defaults come from the task definition, values are supplied per scan, and they stay constant for all analyses of one scan. Passed to every `schedule` and `run` call. | settings |
| **scan config** | Parameters for creating analyses (for example Tranco list and limit). Passed to `schedule`. | |
| **analysis config** | The input of one analysis (for example one domain). Produced by `schedule`, passed to `run`. | job input, target |
| **effective config** | A task config or scan config after JSON-Schema validation with defaults filled (ajv `useDefaults`). The scan stores only effective configs. | |
| **scan settings** | The platform-level knobs of a scan: `workers`, `processes`, `timeoutMs`, `maxAttempts`, `backoff`, `resources` (per process), `maxAnalysesPerProcess`, `nodeSelector`, `privileged`. Defaults come from the manifest `defaults`. | scan config (that is the task-defined one) |
| **scan** | One execution of a task revision with a task config, a scan config and scan settings. | campaign, run (reserved) |
| **schedule** (operation) | `schedule(ctx, scanConfig, taskConfig) → stream of AnalysisConfig`, executed in the scheduler worker. | cron, recurring (reserved for future time-based scans) |
| **run** (operation) | `run(ctx, analysisConfig, taskConfig) → Result`, executed in runner workers. | execute, job |
| **analysis** | One unit of work produced by `schedule`, identified by `<scanId>-<seq>`. It ends in a typed result or an error. | unit, job, item |
| **seq** | The 0-based position of an analysis in the scan's schedule stream; deterministic for a deterministic schedule. | index |
| **result** | The typed output of one successful analysis (Result schema, output mode). | output |
| **file** | A binary output attached to an analysis, stored in RustFS (S3) and referenced from results by a **FileRef** `{id, name, size, sha256, contentType}` (JSON Schema annotation `"x-scantor": "file"`). | artifact, blob |
| **attempt** | One execution of `run` for an analysis within a round (1-based). Retries create new attempts. | try |
| **execution** | One delivery of an analysis message to a runner, identified by a fresh uuid `executionId`. Duplicate executions of the same attempt are possible and deduplicated. | |
| **round** | The retry-failed generation of a scan (starts at 1; each retry-failed increments it). Analyses carry the round they were last (re)scheduled in. | |
| **worker** | One Docker container running a revision's image for one scan, with role `scheduler` (runs `schedule`, exactly one per scan while scheduling) or `runner` (runs `run`). Its entrypoint is the runtime. Named `scantor-w-<workerId>`. | replica, pod, agent |
| **workers** (setting) | Number of runner workers of a scan. | concurrency, replicas |
| **processes** (setting) | Number of connector processes per worker; resizable live. | concurrency, threads |
| **process** | One connector OS process inside a worker; handles one analysis at a time. | slot (internal runtime term only) |
| **runtime** | The language-agnostic Go process `scantor runtime` inside every worker (and in test runs, `dev run`, describe and check). It is injected by the consumer (`CopyToContainer` of the consumer's own static binary), never baked into images, with one exception: bundles (D24). All retry, timeout, upload, publish and error classification logic lives here. | agent, language runtime |
| **local mode** | The runtime mode without queue or platform (schedule limited, then run in-process), used by `scantor dev run` and test runs; bundle mode runs on its streaming variant ([runtime](runtime.md) §15.6). | |
| **worker token** | `swt_<workerId>.<mac>`: the credential of one worker, HMAC-derived, never stored, valid only while the worker is in an active state ([data model](data-model.md) §6.6). | scan token |
| **scheduler checkpoint** | `{confirmed, tailHash, epoch}`: the contiguous prefix of published-and-confirmed analyses plus the SHA-256 of the canonical JSON of item `confirmed−1`. | progress |
| **epoch** | A per-scan counter incremented for every new scheduler worker; fences duplicate schedulers. | generation |
| **backpressure** | The scheduler treating publish nacks from a full scan queue (`x-overflow=reject-publish`) as "wait and republish". | throttling |
| **circuit breaker** | The ingestor auto-pausing a scan whose recent attempt failure ratio is too high (reason `failureRate`). | |
| **condition** | A bounded, typed status entry on a scan that explains why it is not progressing (for example `workersPending`, `crashLoop`, `brokerAlarm`). | |

### 2.4 Platform internals

| Term | Definition |
|---|---|
| **ingestor** | Orchestrator component that consumes `scantor.results.ingest` and `scantor.dead.ingest`, writes analysis docs with guarded upserts, maintains live counters, runs the circuit breaker and triggers completion. |
| **reconciler** | Orchestrator component that converges infrastructure to recorded intent: scan topology in RabbitMQ, placement and node assignments, node liveness, scheduler supervision, recounts, completion, stall detection, conditions, garbage collection. Level-triggered every 10 s and on MongoDB change streams. |
| **job** | A resumable, leased unit of background work in the `jobs` collection (revision build, test run, script run, scan delete, retry-failed, export, task delete, script delete, user purge, group delete, notification, bundle, opt-out refresh, opt-out preview), executed by the jobs runner. |
| **lock** | A lease document in the `locks` collection that makes a singleton loop safe if a second orchestrator ever runs. |
| **recount** | The authoritative aggregation of analysis statuses for one scan; live counters are only hints. |
| **completion** | The single idempotent conditional update that moves a scan from `running` to `completed` or `failed`. |
| **tombstone** | The minimal scan document kept after a delete (state `deleted`) until `purgeAfter`, so late results are recognised and dropped. |
| **principal** | The typed identity of a request: `user` (session, API key, MCP; it carries the user's group memberships, read fresh for every request), `node`, `worker`, `scriptRun`, `tools`, `setup`, plus the registry `orchestrator` credential ([auth](auth.md)). |
| **scope** (`x-scantor-scope`) | The principal kind an API operation accepts: `owner` (a user acting on resources of their spaces, §2.7), `admin`, `public`, `node`, `worker`, `scriptRun`, `setup`, `tools` ([api](api.md)). |

### 2.5 Scripts

| Term | Definition | Not |
|---|---|---|
| **script** | A folder of one space (`scantor-script.yaml`, `Dockerfile` `FROM ${SCANTOR_BASE}`, entry defining `script = Script(run=…)`) at `.scripts/<name>/` of the space's workspace that evaluates the results and files of the scans of its space on the master. Identified by a server id and a `name` slug unique per space among scripts (a task may share it); a group's script is addressed by its qualified name. No revisions ([scripts](scripts.md)). | notebook, job, plugin, evaluation |
| **script manifest** | The file `scantor-script.yaml` at the script root (`scantor: 1`, `name`, `language`, optional `description`, `entry`, `defaults` {`timeoutMs`, `resources`}). Schema: `schemas/script-manifest.schema.json`; rules S1–S6. | config file |
| **script run** | One execution of a script on a snapshot of its folder taken when the run starts: a local build (`scripts/<scriptId>:<packSha256>`, never pushed), one container `scantor-s-<scriptRunId>` on the master, ending `completed`, `failed` or `cancelled`. It lives in its script's space and reads only scans of that space; its creator is the user who started it. | job, execution (reserved), run (that is the task operation) |
| **script runtime API** | `/api/script-runtime/*`, the only platform API a script-run container can call (scope `scriptRun`, accepted only from the `scantor-scripts` network). | |
| **script-run token** | `ssr_<scriptRunId>.<mac>`: the credential of one script run, HMAC-derived (HKDF label `script-run-token`), never stored, valid only while its run is `running`. | script token |
| **output** | A file a script run stores (`ctx.outputs`), in S3 under `script-runs/<id>/outputs/`. | artifact, result (that is the analysis output) |
| **checkpoint** (script run) | JSON state a script run saves (`ctx.checkpoint`) so that a restart with `resume` continues from it; not the scheduler checkpoint. | |

### 2.6 Bundles

| Term | Definition | Not |
|---|---|---|
| **bundle** | A gzip Docker image archive of one ready revision with the runtime and the revision's defaults baked in. It runs with only Docker. One per revision (collection `bundles`, job `bundle`, S3 `bundles/<taskId>/<bundleId>.tar.gz`), image `localhost/scantor/<task>:<n>`, file `<task>-<n>-<os>-<arch>.bundle.tar.gz` (§11.8). | artifact, export, package, release, version, image archive |
| **bundle run** | One `docker run` of a bundle outside the platform. It ends with plain result files (`results.jsonl`, `files/`, `run.json`) in a run directory under the recipient's mount `/work`. | scan, test run, job, execution, local run |
| **bundle mode** | The runtime mode `scantor runtime bundle`, the bundle image's entrypoint ([runtime](runtime.md) §15.7); its flags are the recipient's interface. | — |
| **bundle info** | `/scantor/bundle.json` inside a bundle image: the revision's describe output, its settings defaults and the platform limits, an allowlist validated by `schemas/bundle.schema.json` (Go `internal/bundle`). | |

### 2.7 Spaces and groups

| Term | Definition | Not |
|---|---|---|
| **space** | Where a resource lives and who may access it: the **personal space** of one user (space id = the user id) or the **group space** of a group (space id = the group id). Every task, script, scan, upload and git credential is in exactly one space (internal `spaceId`; `groupId` in the API, null for a personal space); revisions, test runs, bundles, script runs, workers, exports, jobs and events are in their parent's space. The privileged permission, the worker cap, the storage quota, the workspace cap and the per-space job caps apply per space. API keys, the editor and notification settings stay per user (D28). | namespace, tenant, scope (that is `x-scantor-scope`) |
| **group** | An admin-managed set of users, its members, that share one group space. Identified by a uuid and an immutable `name` slug (task-name rules, unique). Admins create, change and delete groups and add and remove members; every member has the same access (no group roles). A group carries the policies of its space (`canRunPrivileged`, `maxWorkers`) and cannot be deleted while its space holds resources. | team, organisation, org, project |
| **member** | A user in a group's `memberIds`. Access to a group's resources follows current membership, read fresh for every request; resources outlive the member who created them. | |
| **owner** | Who may access a resource: the user of a personal space, or every current member of a group space; admins access every space. The scope `owner` and the ownership helpers ([auth](auth.md) §9) keep this meaning. `ownerId` in API representations is the user of a personal space and null for a group space. | |
| **creator** | The user in a document's `userId`: who created it (the publisher of a revision, the starter of a scan, test run or script run, the requester of an export or bundle). Immutable, unchanged by moves, and it authorizes nothing. | owner (that is the space) |
| **group workspace** | The workspace of a group space: subpath `groups/<groupId>` of `scantor-workspaces`, mounted read-write into the editor of every member at `/home/coder/groups/<groupName>`. A group has no editor home. | shared workspace, team workspace |
| **qualified name** | `<group>/<name>`, the name of a task or script of a group space (`team-a/echo`; revision `team-a/echo@3`), sent as one path segment with the `/` escaped (`team-a%2Fecho`). A bare name always means the caller's personal space, for admins too. | |
| **move** | Rebinding a task, script, scan, upload or git credential into another space the mover may create in (one of the mover's groups or the mover's own personal space). Derived documents follow; the creator stays (§11.10). | transfer, copy |

### 2.8 Responsible scanning

| Term | Definition | Not |
|---|---|---|
| **disclaimer page** | The one public page of a master, served at the disclaimer URL by the orchestrator's disclaimer listener (container port 3002) and rendered from the disclaimer content. It tells the operators of scanned hosts who scans them and how to opt out. It is published while the disclaimer URL is set, an admin enabled it and its content is not empty (§11.11). | landing page, abuse page, info page |
| **disclaimer content** | The admin-written Markdown or HTML source of the disclaimer page (with a title for the Markdown layout), with the placeholders `{{optOutForm}}`, `{{disclaimerUrl}}` and `{{visitorIp}}`. One document per master (`meta` `disclaimer`), changed through the API. | template (reserved for schedule templates), source code |
| **disclaimer URL** | `SCANTOR_DISCLAIMER_URL`: the origin of the disclaimer page, on a host name of its own (Traefik `disclaimer.<SCANTOR_DOMAIN>`, any host through a tunnel route to `orchestrator:3002`, or the direct port). While the page is published, task code gets it as `SCANTOR_DISCLAIMER_URL` (`ctx.disclaimer_url`, `ctx.disclaimerUrl`, `ctx.DisclaimerURL()`) to put into its user agent. | landing URL |
| **opt-out form** | The script-free form that the `{{optOutForm}}` placeholder renders. Submissions are accepted only while the page is published and its content contains the placeholder ("form active"). | — |
| **opt-out request** | One submission of the opt-out form: 1–32 opt-out targets, an optional name, email and message, the submitter's client address and user agent. `pending` until an admin approves (all or some targets) or rejects it; decided requests expire after `SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS`. | ticket, complaint |
| **opt-out target** | An IPv4 or IPv6 address, a CIDR range, a domain (which covers its subdomains) or an AS number (`AS64500`), in canonical form. Private and special ranges, ranges broader than /8 (IPv4) or /16 (IPv6), local names, public suffixes and reserved AS numbers are refused on every channel. | — |
| **opt-out** | One entry of the opt-out list: a target that no worker may reach, created by approving a request or by an admin directly. A domain opt-out is refused by the node resolvers and, with `blockAddresses`, also blocks the addresses the domain resolves to; an AS number blocks the prefixes it announces. | exclusion, block rule |
| **opt-out list** | All opt-outs of the master (collection `optOuts`). | deny list (that is `SCANTOR_NODE_EGRESS_DENY`), blacklist, exclusion list |
| **blocklist** | The compiled opt-out list that nodes enforce: aggregated IPv4 and IPv6 prefixes (addresses, ranges, the addresses of domains with address blocking, the prefixes of AS numbers, minus the master's own addresses) and domain names, with a `revision`, a `requiredRevision` (advanced only when the address coverage grows) and a `sha256` (`meta` `optOutBlocklist`). | deny list, firewall list, blacklist |
| **opt-out refresh** | The job (`optOutRefresh`) that resolves domain opt-outs (A and AAAA) and expands AS-number opt-outs (announced prefixes, RIPEstat) once a day and on every change, and compiles the blocklist. Previews of pending requests are a separate, budgeted job (`optOutPreview`). | sync |
| **opt-out table** | The nftables table `inet scantor_optout` that every node daemon's netpol helper installs on its worker bridges; it rejects packets from workers to the blocklist's prefixes ([nodes](nodes.md) §9.3). | firewall rule, deny chain |
| **enforcement mode** | `SCANTOR_OPT_OUT_ENFORCEMENT`: `strict` (placement uses only nodes that enforce the required revision, daemons start worker containers only once their table covers it, test runs wait for the built-in node) or `bestEffort` (nodes that cannot enforce still get workers; the dashboard warns). | — |

### 2.9 Exports

| Term | Definition | Not |
|---|---|---|
| **export** | A rendering of a scan's selected analyses made by the `export` job: one JSONL or CSV file, or a parquet export. Lives in its scan's space; expires `SCANTOR_EXPORT_RETENTION_DAYS` after its creation. | dump, snapshot, dataset, bundle, package, artifact |
| **parquet export** | An export of format `parquet`: the export tables in parts, the export manifest, `SHA256SUMS`, the index lists and the download lists under its prefix `exports/<scanId>/<exportId>/`. It links the scan's files and never copies them (§11.12, D33). | archive, package, dataset |
| **export table** | `analyses` (one row per analysis) or `files` (one row per file of those analyses): typed Parquet whose `config` and `result` columns come from the revision's schemas ([data model](data-model.md) §4.14.1, §4.14.2). | dataset, dump |
| **part** | One seq range of both export tables (`tables/<table>/part-<n5>-<writeId>.parquet`) with its download lists, written by one export writer run and committed as a whole. | shard, chunk, batch |
| **export writer** | The hidden subprocess `scantor exports write-parquet` that writes the two table files of one part from masked row lines (`internal/exporttables`, the only importer of parquet-go). | exporter, converter |
| **export manifest** | `manifest.json` of a parquet export: the selection and its completeness, a masked snapshot of the scan, the schemas, the layout, the column tree and every part and list with its size and SHA-256 (`schemas/export-manifest.schema.json`). | "manifest" alone (that is `scantor.yaml`), index |
| **download list** | `index.txt`, `index.aria2` and the per-part `lists/files-<n5>-<writeId>.{txt,aria2,sha256}`: paths relative to an export link, without any secret, for wget, aria2c and `sha256sum -c`. | file list, URL list, manifest |
| **export link** | `<SCANTOR_PUBLIC_URL>/dl/<exportId>/sdl_<token>/`: the per-user secret base URL of a ready parquet export, returned only by `getExportLinks`. A bearer credential: whoever holds it downloads the export and every file it lists while the export is ready and unexpired, its links were not revoked and its user can still read the scan. | share link, public link, signed URL, presigned URL (S3's), capability (MCP's), grant |
| **file seal** | The 44-character path segment below an export link that proves one file belongs to the export's selection; minted only by the export job, carried in the download lists, not secret. | token, signature |

## 3. System overview

```
   users (browser, CLI, MCP agents)                     remote nodes (outbound only)
        │ https (public URL or tunnel URL)                  │ https / amqps / s3 / registry
        │      operators of scanned hosts: https (disclaimer URL, Traefik or tunnel)
        ▼                                                   ▼
 ┌──────────────────────────── master ─────────────────────────────────────────────┐
 │  traefik (optional, :443 HTTP + TCP SNI)                                        │
 │  cloudflared (optional, outbound only): tunnel URL ─► orchestrator:3000         │
 │                           disclaimer host (second route) ─► orchestrator:3002   │
 │      │                                                                          │
 │  orchestrator ── UI · REST /api · /mcp · editor origin · registry token server  │
 │      │  disclaimer page (:3002) · ingestor · reconciler · jobs runner ·         │
 │      │  task-pipeline driver · workspace helper runner · editor manager ·       │
 │      │  opt-out refresh · metrics                                               │
 │      ├── MongoDB (rs0)   RabbitMQ (vhost scantor)   RustFS (bucket)   registry  │
 │      │                                                                          │
 │      └── host Docker daemon ── builds · helpers · editors · test & script runs  │
 │                                                                                 │
 │  built-in node daemon (scantor node) ── host Docker daemon ── master workers    │
 │                                   └── node resolver (DNS) · opt-out table ·     │
 │                                       metrics helper (node metrics)             │
 └─────────────────────────────────────────────────────────────────────────────────┘
        remote node: scantor node ── local Docker daemon ── remote workers,
                     node resolver (DNS), opt-out table on the worker bridge,
                     metrics helper (node metrics)
        worker = task image + injected runtime + connector processes
```

## 4. Components

### 4.1 Orchestrator internal components

The orchestrator is one Node.js 26 process (Nitro `node-server` preset). Which background components run
is selected by `SCANTOR_COMPONENTS` (comma-separated subset of `api`, `ingestor`, `reconciler`), so the
same image can later be split into several compose services; `api` and `reconciler` share process-local state
until a shared store exists (§14), so they run in one process. Everything below runs inside it.

| Component | Runs in | Responsibility | Main collections / systems |
|---|---|---|---|
| **REST API** | `api` | All `/api/*` routes (Nitro file routes with `defineRouteMeta`), zod validation, error envelope, OpenAPI at `/api/docs/openapi.json` ([api](api.md)). Handlers record intent; they never perform long infrastructure work inline. | all |
| **MCP server** | `api` | `/mcp` (Streamable HTTP, stateless). Tools generated from the OpenAPI document (curated by `x-mcp`), executed by loopback calls to the REST API with a single-use internal capability ([mcp](mcp.md)). | – |
| **auth** | `api` | better-auth (`/api/auth/*`, Mongo adapter, admin, passkey, api-key, jwt, mcp, cimd plugins; one instance per configured origin, public URL and tunnel URL, [auth](auth.md) §2.2) plus one global middleware that resolves the typed principal for every request and enforces route prefixes, the operation registry built from the runtime OpenAPI document (deny by default), scopes, bans, CSRF origin checks and body caps ([auth](auth.md) §5). A user principal carries the user's group memberships, read fresh for every request and never cached (a failed read is 503 `unavailable`, never 401). | better-auth collections, `groups` |
| **ingestor** | `ingestor` | Consumes `scantor.results.ingest` (results and attempt events) and `scantor.dead.ingest` (dead-lettered analyses and poison results). Guarded upserts, duplicate handling, live counters, rate window, circuit breaker, completion trigger ([queue](queue.md)). | `analyses`, `scans`, `events` |
| **reconciler** | `reconciler` | Level-triggered loops (10 s tick + change streams, under `locks`): scan topology ensure/remove, `creating → running`, placement and node assignment revisions, node offline detection and lost workers, scheduler supervision and epochs, periodic recount and completion, stall detection and gap fill, scan conditions, boot sweeps (orphan RabbitMQ users and queues, orphan helper/test-run/build/editor containers), GC (draft images after `SCANTOR_DRAFT_IMAGE_RETENTION`, leftover `scantor-bundle/*` tags of stopped bundle steps, tombstones, registry garbage collection every `SCANTOR_REGISTRY_GC_INTERVAL` under the `registryGc` lock, [deployment](deployment.md) §14.1; the tasks GC also finishes or rolls back interrupted task moves, §11.10), editor reaper (idle timeout, editor-key expiry, and mounted groups the user is no longer a member of). | `scans`, `workers`, `nodes`, `editors`, `locks` |
| **jobs runner** | `api` (kinds `revisionBuild`, `testRun`, `scriptRun`, `bundle`) and `reconciler` (kinds `scanDelete`, `scanRetryFailed`, `export`, `taskDelete`, `scriptDelete`, `userPurge`, `groupDelete`, `notification`, `optOutRefresh`, `optOutPreview`) | Claims queued jobs with a lease, executes them with a resumable cursor, retries with backoff, enforces per-kind concurrency (`SCANTOR_BUILD_CONCURRENCY`, `SCANTOR_TEST_RUN_CONCURRENCY`, `SCANTOR_SCRIPT_RUN_CONCURRENCY`) and a per-space cap where a kind defines one (`scriptRun`: `SCANTOR_SCRIPT_RUN_CONCURRENCY_PER_USER`; `export`: `SCANTOR_USER_MAX_CONCURRENT_QUERIES`; one `bundle` job), keyed by the job's space, so the jobs of one group space share the cap whoever started them. Parquet exports also need one of `SCANTOR_EXPORT_PARQUET_WRITERS` export writer slots per part; a job that finds none saves its cursor, keeps its place in a FIFO and defers itself, so it never holds a slot of its kind while it waits, and the `export` kind runs `SCANTOR_EXPORT_PARQUET_WRITERS` + 4 jobs per process (§11.12). | `jobs` |
| **task-pipeline driver** | `api` (the publish request, `revisionBuild` / `testRun` jobs) | Stores the revision snapshot from a workspace helper in S3 synchronously at publish (§11.1 step 6); streams the stored snapshot (`revisionBuild`) or a live helper snapshot (`testRun`) into `scantor task build` (spawned as a subprocess of the orchestrator, talking to the host Docker daemon), stores NDJSON build events as the build log, records structured errors and the describe output. Drives `scantor script build` for script runs the same way, and `scantor task bundle` for bundles (the `bundle` job, §11.8), streaming the archive from fd 3 into S3. The `export` job (reconciler) drives the export writer `scantor exports write-parquet` with the same runner, once per part of a parquet export: masked row lines on stdin, the analyses part on fd 3 and the files part on fd 4, both streamed into S3 (§11.12). Never uses dockerode for builds. | `revisions`, `testRuns`, `scriptRuns`, `bundles`, `exports`, S3 `snapshots/`, `build-logs/`, `script-runs/`, `bundles/`, `exports/` |
| **workspace helper runner** | `api` | Starts throwaway helper containers (`scantor workspace <op>`, ops in §4.2) as uid 1000:1000 with one space's workspace subpath only (`<userId>` or `groups/<groupId>`; `services/helpers/space.ts` is the only mapping from a document's space to it), `--network none` (git ops: `scantor-egress`), read-only rootfs, `--cap-drop ALL`, pids/memory/time limits (`SCANTOR_HELPER_PIDS_LIMIT`, `SCANTOR_HELPER_MEMORY_LIMIT`, `SCANTOR_HELPER_TIMEOUT`), at most `SCANTOR_HELPER_CONCURRENCY` at once and `SCANTOR_HELPER_CONCURRENCY_PER_USER` per acting user (across the personal and group workspaces), a per-space read/write lock, managed labels; moves data over stdin/stdout only. Exceptions: `prepare` (root, §7), `init`/`purge` (whole volumes, §7), `move` (the whole `scantor-workspaces` volume under the exclusive locks of both spaces, §11.10) and `list`/`read --archive`, which read a revision snapshot from stdin and mount no volume ([editor](editor.md) §9). | volumes `scantor-workspaces`, `scantor-editor-home` |
| **editor manager** | `api` | Starts, idles out and stops per-user editor containers, each mounting the user's personal workspace and the group workspaces of the user's groups at its start, and stops an editor at once when its user leaves a mounted group or the group is deleted (the `editor` membership hook, stop reason `groupsChanged`); serves the editor origin on a **dedicated HTTP listener on container port 3001** that accepts only the `SCANTOR_EDITOR_URL` host (421 otherwise) and relays HTTP and WebSocket bytes to the user's code-server unix socket; mints a new per-user `editor` API key (`sk_scantor_editor_…`, lifetime `SCANTOR_EDITOR_API_KEY_TTL`) at every editor start and revokes it at every stop (the reaper stops an editor 5 minutes before `editors.apiKeyExpiresAt`); one-time-code cookie handoff ([editor](editor.md) §6–§8). | `editors`, better-auth `apikey` |
| **registry token server** | `api` | `/api/registry/token` (GET+Basic and POST form flows), ES256 JWTs from an HKDF-derived key; writes the public JWKS file and the registry HTTP secret the registry reads; grants nodes `pull` only on repositories of their current assignments and the orchestrator credential `pull`/`push`/`delete` on `tasks/*` plus catalog ([nodes](nodes.md) §10, [api](api.md) §6). | `nodes`, `workers` |
| **notifications** | every component that writes events (the event sink); `reconciler` (the `notification` jobs) | Push notifications through the one ntfy server of `SCANTOR_NTFY_URL` (§11.6): an event sink maps each written event onto a trigger, creates one `notification` job per subscribed recipient of the subject's space (its owner, or every current member of a group) through a 30 s settings cache, and the job re-checks the recipient's access and publishes the message with the recipient's topic and token ([api](api.md) §4.3). | `notificationSettings`, `events`, `jobs`, `groups` |
| **groups** | `api` (routes `/api/groups`) and `reconciler` (job `groupDelete`) | Admin-managed groups and their members (`groups.memberIds`, [data model](data-model.md) §4.22), the membership hooks (`registerGroupMembershipHook`, `server/utils/groups.ts`) that domain areas register for a member's removal and a group's deletion (the editor stops), the `groupDelete` job (check that the space is empty, stop the members' editors, purge the group workspace, delete the space's finished jobs and events, delete the group) and user-purge step 5 (remove the user from every group, §11.10). | `groups` |
| **script runner** | `api` (job `scriptRun`, the script runtime API) and `reconciler` (job `scriptDelete`, component task `scripts-gc` under the `scriptsGc` lock) | Snapshots a script folder at run start, builds it (`scantor script build`), runs it in one hardened container `scantor-s-<id>` on the internal network `scantor-scripts` with the runtime injected, follows its log into `scriptRunLogs`, adopts the container after an orchestrator restart, enforces the timeout, serves `/api/script-runtime/*` (analysis streams, file URLs, progress, checkpoints, outputs, the outcome) and garbage-collects stale runs, orphan containers, old images and expired runs, and settles interrupted script moves (§11.7, [scripts](scripts.md)). | `scripts`, `scriptRuns`, `scriptRunLogs`, S3 `script-runs/` |
| **disclaimer listener** | `api` | Serves the disclaimer page on a **dedicated `node:http` listener on container port 3002**, started only while `SCANTOR_DISCLAIMER_URL` is set: it answers only the disclaimer URL's host name (421 otherwise), `GET`/`HEAD /` (the page rendered from the disclaimer content, cached per revision) and `POST /opt-out` (the opt-out form: urlencoded, at most 64 KiB, request-origin checks, refusal of `scantor-sandbox` peers, a honeypot, per-client-network limits), and 404 for every other path; no `/api`, `/mcp` or `/_nuxt` (§11.11, [security](security.md) §6.26). The admin routes `/api/disclaimer` edit the disclaimer content. | `meta` (`disclaimer`), `optOutRequests` |
| **opt-out refresh** | `reconciler` (component task `opt-out-refresh` under the `optOutRefresh` lock; jobs `optOutRefresh`, `optOutPreview`) and `api` (routes `/api/opt-outs`, `/api/opt-out-requests`, `/api/node/opt-out`) | The opt-out list and its blocklist (§11.11): admin routes to review opt-out requests and to change opt-outs; a 15 s loop that creates the `optOutRefresh` job daily, after every change and for pending or failed resolutions, and the `optOutPreview` job for pending requests without previews; the refresh job resolves domains (A, AAAA) and expands AS numbers (RIPEstat) without ever shrinking on one observation, compiles the blocklist (aggregated, capped by exclusion, minus the master's own addresses), and wakes every node's assignments long-poll on a new revision; the preview job computes the previews of pending requests within a fixed budget. Delivers the blocklist descriptor in the assignments and the full list at `/api/node/opt-out`, and gates placement and test runs on the nodes' reports in strict mode ([nodes](nodes.md) §9, §12). | `optOuts`, `optOutRequests`, `meta` (`optOutBlocklist`), `jobs`, `nodes` |
| **export links** | `api` (route `/dl/*`, operations `getExportLinks`, `revokeExportLinks`) | Serves the export links of parquet exports outside `/api` (no principal, no OpenAPI entry): `/dl` verifies the link token and the file seal before any database read (404 for anything malformed or forged), decides access at request time with a 5 s cache (410 `exportGone` once the export, its epoch or the user's access is gone), limits failures per client network (429), and answers an empty-body 302 to a fresh 10-minute presigned GET or HEAD on `SCANTOR_S3_PUBLIC_URL`, so the bytes go from RustFS to the client. Refused through the tunnel (§11.12, [api](api.md) §9). | `exports`, `scans`, `groups`, the user cache |
| **metrics** | `api` | `/api/metrics` in Prometheus text format (admin principal, typically an admin API key): scans by state, queue ready/unacked/delayed per scan, ingest rate and lag, workers by state, node heartbeat age, RabbitMQ alarms, jobs by kind/state, HTTP requests, opt-out requests and opt-outs, opt-out form submissions and the nodes that enforce the opt-out list ([deployment](deployment.md)). | in-memory + RabbitMQ management API |

Orchestrator boot order (the process exits non-zero on any failure before step 7):

1. Configuration and startup guard ([security](security.md) §6.11 CFG-2, whose algorithm is authoritative):
   parse every variable (invalid security-relevant values abort). The deployment is **public** when the host
   of `SCANTOR_PUBLIC_URL` or `SCANTOR_EDITOR_URL` is not loopback (`localhost`, `*.localhost`,
   `127.0.0.0/8`, `::1`), `COMPOSE_PROFILES` contains `traefik` or `cloudflare-tunnel`, `SCANTOR_TUNNEL_URL`
   is set, the host of `SCANTOR_DISCLAIMER_URL` is set and not loopback, or `SCANTOR_BIND_ADDRESS` /
   `SCANTOR_ADMIN_BIND_ADDRESS` is not a loopback address. In public mode,
   refuse to start when **any** environment value ends in `-insecure-dev`, a core secret (`SCANTOR_SECRET`,
   `SCANTOR_MONGO_PASSWORD`, `SCANTOR_RABBITMQ_PASSWORD`, `SCANTOR_S3_SECRET_KEY`, `SCANTOR_MONGO_EXPRESS_PASSWORD`,
   `SCANTOR_MONGO_EXPRESS_SECRET`, and `SCANTOR_MONGO_ANALYTICS_PASSWORD` while the analytics user exists)
   is shorter than 16 characters, or `SCANTOR_ADMIN_PASSWORD` is set and shorter than 16 characters, unless
   `SCANTOR_ALLOW_INSECURE_DEFAULTS=true`. Always refuse when `SCANTOR_EDITOR_URL` has the same origin as
   `SCANTOR_PUBLIC_URL`, when `SCANTOR_TUNNEL_URL` or `SCANTOR_DISCLAIMER_URL` breaks one of its rules (the
   disclaimer URL's host name differs from every other host name of the master, [deployment](deployment.md) §10.3),
   and when `COMPOSE_PROFILES` contains `cloudflare-tunnel` while both `SCANTOR_TUNNEL_URL` and
   `SCANTOR_DISCLAIMER_URL` are empty ([auth](auth.md) §4.5). Only variable names are logged.
2. Connect MongoDB (replica set `rs0`, wait until primary), run migrations under the `migrations` lock (schema
   version 2, `spaces`, backfills the space fields of §2.7 and replaces the per-user unique indexes by per-space
   ones; there is no downgrade), ensure all indexes ([data model](data-model.md)), ensure the read-only `scantor_query` user and, while
   `SCANTOR_EXPOSE_MONGO=true` or `SCANTOR_MONGO_EXPRESS_READONLY=true`, the read-only analytics user
   ([deployment](deployment.md) §4.3).
3. Initialise better-auth, one instance per configured origin, one after another, so that only the first seeds the
   OAuth resource rows ([auth](auth.md) §2.2). Ensure the indexes of its collections, link every stored OAuth
   client to the `/mcp` resource of every configured origin it lacks (a client registered before a tunnel URL was
   set works through it too), and delete `jwks` keys that can no longer be decrypted with the current secret
   (after a `SCANTOR_SECRET` change), so the jwt plugin creates a new key. If no user exists, create the first admin from `SCANTOR_ADMIN_EMAIL` /
   `SCANTOR_ADMIN_PASSWORD`, otherwise generate the in-memory setup token (`sst_…`) and log `[setup] no
   users exist; open <SCANTOR_PUBLIC_URL>/setup?token=<token> to create the first admin` ([auth](auth.md) §7).
4. Ensure the S3 bucket `SCANTOR_S3_BUCKET`, its CORS and lifecycle rules.
5. Ensure the RabbitMQ vhost `scantor`, exchanges, global queues and their bindings ([queue](queue.md)
   §3.5; scantor defines no RabbitMQ policies).
6. Registry and Docker objects:
   - write `jwks.json` and `http-secret` (HKDF label `registry-http`, hex) atomically into the
     `scantor-registry-auth` volume (the registry's wrapper entrypoint waits for both files);
   - upsert the built-in node record (name `builtin`) and set its `tokenHash` to the SHA-256 of the
     HKDF-derived built-in node token (§9);
   - warn when a public endpoint is plaintext on a public address, which remote nodes refuse
     ([nodes](nodes.md) §11);
   - ensure the Docker network `scantor-egress` (bridge, `com.docker.network.bridge.enable_icc=false`,
     managed labels; a plain bridge only with `SCANTOR_ALLOW_UNISOLATED_NETWORKS` on a daemon that cannot
     isolate, [nodes](nodes.md) §6.8) and the volumes `scantor-workspaces` and `scantor-editor-home`, which compose does not
     create because no compose service uses them ([deployment](deployment.md) §5);
   - inspect the subnets of the compose network `scantor-scripts` for the peer restriction of the script
     runtime API (`35.scripts.ts`, order 650; a missing network is a warning, and the API refuses every
     request until it exists, [scripts](scripts.md) §9.3);
   - when `SCANTOR_IMAGE_PREFIX` is not empty, start a background pull of the editor image.
7. Start the components selected by `SCANTOR_COMPONENTS` (the reconciler begins with its boot sweeps) and
   serve container port 3000 (dashboard, `/api`, `/mcp`) and, where the `api` component runs, container
   port 3001 (editor origin) and, while `SCANTOR_DISCLAIMER_URL` is set, container port 3002 (disclaimer page).

Nitro listens on port 3000 from process start, while steps 1–6 run. Until boot completes, `/api/*`
answers 503 `unavailable` except `/api/health`, `/api/docs` and `/api/docs/openapi.json`: boot builds the
operation registry ([auth](auth.md) §5.4) from that document as its last step, through Nitro's
in-process `localFetch`.
Steps 4–6 retry their dependency for up to 60 s before failing, so a dependency that is still starting
does not end the process. Boot steps are registered by Nitro plugins (`server/plugins/00.boot.ts` for
the foundation; domain plugins `20`–`89` add their own, for example the registry files, the built-in
node and the transport warning of step 6 in `60.nodes.ts`, and the editor reaper's first sweep in
`70.editor.ts`) and run in order by `server/plugins/99.start.ts`.

Orchestrator shutdown (SIGTERM, SIGINT; compose `stop_grace_period: 30s`):

1. At the signal the components stop, in reverse start order: loops end, jobs runners requeue their
   running jobs (an interrupted build goes back to `queued`, [data model](data-model.md) §6.4), the
   ingestor stops consuming, the editor and disclaimer listeners close. The shutdown signal aborts first, so node offline
   detection ends at once, and API waits ([api](api.md) §1.9) and node assignments long-polls answer at
   once with the current state. A signal during boot runs no further boot step and starts no component.
2. Meanwhile Nitro's graceful shutdown stops accepting connections and drains the open requests, which
   are served normally (the API stays available until the process exits).
3. On Nitro `close` the AMQP and MongoDB clients close and the process exits 0.

Nodes and runtimes keep working while the orchestrator is away ([nodes](nodes.md) §7.4, [runtime](runtime.md)).
After the restart, offline detection first waits for its grace, so no node goes offline because its
backed-off daemon has not reported yet.

### 4.2 The `scantor` binary

One static Go binary (`CGO_ENABLED=0`, module `github.com/lonetis/scantor`, `cmd/scantor`). It is shipped in
the image `ghcr.io/lonetis/scantor` (plus `git`), bundled into the orchestrator image, released as native
binaries (darwin/linux × amd64/arm64), and injected into every container that needs the runtime. The node
resolver's DNS code (the zdns library, imported only by `internal/resolver`) is part of the same binary, which
costs about 5 MB in every injection and bundle ([development](development.md) §11; D26), and so is the export
writer's Parquet code (parquet-go, imported only by `internal/exporttables`), about 6 MB more (D33).

| Role | Command | Who runs it | Where it runs |
|---|---|---|---|
| CLI | `scantor <command>` (`init`, `validate`, `dev run`, `dev debug`, `push`, `tasks …`, `revisions …`, `scripts …`, `scans …`, `analyses …`, `export`, `exports list \| get \| delete \| links \| revoke-links \| download`, `files get`, `uploads …`, `credentials …`, `groups …`, `jobs …`, `nodes …`, `disclaimer get \| set \| preview`, `opt-outs list \| get \| create \| update \| delete \| check \| blocklist \| refresh \| export \| import`, `opt-outs requests list \| get \| approve \| reject \| delete`, `templates list \| estimate`, `whoami`, `instance`, `version`) | users, CI, agents | host (native binary or docker shim `scantor.sh`), editor container |
| node daemon | `scantor node` (`node healthcheck`; hidden: `node netpol-apply` of the netpol helper, which applies the egress deny chain and the opt-out table from one JSON document on stdin, [nodes](nodes.md) §9; `node resolver serve \| healthcheck \| probe` of the node resolver, [nodes](nodes.md) §6.11; `node metrics serve \| healthcheck` of the metrics helper, [nodes](nodes.md) §6.13) | operators; the daemon starts its netpol helper, node resolver, resolver probe and metrics helper itself | built-in node service on the master; `docker run … ghcr.io/lonetis/scantor node` on remote nodes; the hidden commands in containers of the daemon's own image |
| runtime | `scantor runtime` (hidden; modes `worker`, `local`, `describe`, `check`, `script`, `bundle`) | node daemon (workers), task pipeline (describe/check), CLI `dev run` and test runs (local), `scriptRun` job (script); `bundle` is the entrypoint of bundle images, the one runtime command users start themselves (through `docker run`, §11.8) | inside task and script-run containers at `/scantor/scantor`; baked into bundle images at the same path |
| task pipeline | `scantor task pack \| check-static \| build \| bundle` (hidden; NDJSON events, structured errors `{phase, file?, line?, message}`; `bundle` derives the bundle image of a revision image and writes its archive to a file descriptor, [tasks](tasks.md) §9.11) | orchestrator (subprocess; `bundle` only from the `bundle` job), CLI `validate`/`push`/`dev run` | orchestrator container; user host |
| script pipeline | `scantor script build` (hidden; pack → static → build of a script folder, same events and exit codes, never pushed; [scripts](scripts.md) §4) | orchestrator (subprocess of the `scriptRun` job) | orchestrator container |
| export writer | `scantor exports write-parquet - --output-fd 3 --files-fd 4 --events ndjson` (hidden; stdin: a header line validated against `schemas/export-writer.schema.json`, then one masked row per line; fd 3: the analyses part, fd 4: the files part; NDJSON events with a final `result`; exit 0, 2 for invalid input, 3 for a platform error; [data model](data-model.md) §4.14.1) | orchestrator (subprocess of the `export` job, one run per part of a parquet export, §11.12) | orchestrator container |
| workspace helpers | `scantor workspace` (hidden) `prepare \| init \| purge \| move \| list \| read \| write-files \| delete-files \| scaffold \| extract \| git-clone \| git-pull \| commit \| discard \| snapshot` (`list` and `read` also with `--archive`: a tar.gz on stdin, no volume, used for revision snapshots). `init` and `purge` select one space with `--user <id>` or `--group <id>`; `move --from <space> --to <space>` (`user:<id>` or `group:<id>`) renames one task or script folder from one space's workspace into another's. `extract` and `git-*` stage into the space's `.scantor-staging/<id>`; `commit` replaces a task folder atomically from staging ([editor](editor.md) §9). Folder operations address a task (`--task <name>`) or a script (`--script <name>`, folder `.scripts/<name>`); `extract --kind task\|script` | workspace helper runner | throwaway helper containers (scantor image) |
| template tools | `scantor templates list \| estimate` | orchestrator (scan-size estimate), CLI | orchestrator container; user host |
| hidden developer commands | `scantor conformance` (plus `scantor conformance exec` inside the fixture container, [protocol](protocol.md) §12) and `scantor docs cli` (regenerates `docs/guide/cli.md`, also refreshes the guides' snippet includes); not shown in `--help` | `just test-conformance`, `just docs` | containers started by `just`; `conformance exec` inside the conformance fixture containers |

The binary contains no per-language switch: everything language-specific comes from
`schemas/languages.json` and the base image ENV contract (`SCANTOR_LANGUAGE`, `SCANTOR_CONNECTOR_CMD`,
`SCANTOR_CHECK_CMD`, `SCANTOR_DEBUG_CMD`, `SCANTOR_DEBUG_PORT`, `SCANTOR_SCRIPT_CMD`, `WORKDIR /task`).

Runtime injection: every consumer creates the task container with entrypoint `/scantor/scantor runtime …`,
copies its own binary to `/scantor/scantor` with `CopyToContainer`, then starts it. Bundles are the exception
(D24): the bundle step builds the runtime binary into a layer of the bundle image, because a recipient has
nothing that could inject it. A consumer that is not
a linux binary of the Docker daemon's architecture (a native CLI on macOS, a cross-architecture daemon)
extracts the linux binary for the daemon's architecture once from the scantor image (below) and caches it
in the user cache directory ([tasks](tasks.md) §9.6). The connector protocol version is negotiated in
`hello`; the runtime supports protocol N and N−1.

Image references used by the binary (base images for builds, the scantor image for runtime extraction):

- Compiled-in defaults come from `internal/version`, set with `-ldflags -X` at build time: `ImagePrefix`
  and `Version`. Release builds use `ghcr.io/lonetis/` and the release version; development builds use an
  empty prefix and `dev`, so they reference `scantor-base-<base>:dev` and `scantor:dev`.
- When `SCANTOR_IMAGE_TAG` is non-empty in the environment, the pair `SCANTOR_IMAGE_PREFIX` /
  `SCANTOR_IMAGE_TAG` replaces the compiled-in pair. The orchestrator passes its own values to every
  `scantor task …` subprocess, so revisions and test runs build on exactly the base images of the
  deployment (also for images built from `main`, whose version string has no image tag). A native CLI
  normally has neither variable set and uses its own version. The docker shim `scantor.sh` always passes
  the pair of the image it runs (default `ghcr.io/lonetis/` and the release the shim was downloaded
  with), so the containerized CLI references the base images of its own version; it runs as the invoking
  user with the Docker socket's group, `HOME=/tmp` and the current directory mounted at the same path. The
  socket is `SCANTOR_DOCKER_SOCKET` (rootless Docker: `/run/user/<uid>/docker.sock`); under rootless Docker,
  which maps container root to the invoking user and cannot start containers as other host uids, the shim
  runs as root in the container instead, so files it writes still belong to the user.
  `host.docker.internal` names the host for the CLI's loopback rewrite: `--add-host
  host.docker.internal:host-gateway` on Docker Desktop, and on a Linux Docker Engine `--network host` with
  `--add-host host.docker.internal:127.0.0.1`, because Docker publishes a port bound to `127.0.0.1` (the dev
  stack's `SCANTOR_BIND_ADDRESS`) only on the host's loopback, never on the gateway address.
- The reference is `<prefix><image>:<tag>` (for example `ghcr.io/lonetis/scantor-base-python:1.4.0`); the
  task pipeline pins base images by digest at build time.

### 4.3 Images

All images are defined once in `docker-bake.hcl` ([development](development.md) §10), built by GitHub
Actions and pushed to GHCR: pushes to `main` are tagged `sha-<short>`, and `latest` moves to them once the
commit's `test.yml` run passed; release tags `vX.Y.Z` are tagged `X.Y.Z`, `X.Y` and `sha-<short>`. Dev builds use the same names without the registry prefix and
the tag `dev` (`SCANTOR_IMAGE_PREFIX` empty, `SCANTOR_IMAGE_TAG=dev`). The dev stack
(`docker-compose.dev.yml`) builds every image from source through `docker-bake.hcl`; the orchestrator's
`dev` target contains the `scantor` binary and runs Nuxt in dev mode with the source bind-mounted for hot
reload. A Go change is picked up by `just up` (a cached rebuild); host-built binaries are never mounted
([development](development.md), [deployment](deployment.md)).

| Image | Built from | Contents |
|---|---|---|
| `ghcr.io/lonetis/scantor` | root `Dockerfile` | `alpine:3.24` with the static `scantor` binary at `/usr/local/bin/scantor` (entrypoint) + `git`, CA certificates, `iptables` and `nftables` (the netpol helper, [nodes](nodes.md) §9); CLI, node daemon, workspace helpers, runtime source for injection. Default user root (the node daemon needs the Docker socket); helper containers override it (§7) |
| `ghcr.io/lonetis/scantor-orchestrator` | `orchestrator/Dockerfile` | Node 26 (alpine), built Nuxt output, the `scantor` binary at `/usr/local/bin/scantor` (git operations run in workspace helpers, not here) |
| `ghcr.io/lonetis/scantor-editor` | `editor/Dockerfile` (stages `toolchain`, `editor`) | code-server 4.141.0, Go 1.27, Node 26, Python 3.14, uv, basedpyright, gopls, delve, connectors at the base-image paths, `scantor` CLI; the `toolchain` stage is reused by `.devcontainer/` |
| `ghcr.io/lonetis/scantor-base-python` | `connectors/python/Dockerfile` | Python 3.14 slim, connector + pinned deps (`PIP_CONSTRAINT`), `PYTHONHASHSEED=0`, ENV contract |
| `ghcr.io/lonetis/scantor-base-js` | `connectors/js/Dockerfile` | Node 26 slim (`node:26.12.1-trixie-slim`) plus the system CA certificates, `@scantor/connector` at `/node_modules/@scantor/connector` (compiled JavaScript, re-exports `z`), typescript and @types/node at `/node_modules`, ENV contract |
| `ghcr.io/lonetis/scantor-base-go` | `connectors/go/Dockerfile` | Go 1.27 (`golang:1.27.3-trixie`), delve, connector at `/opt/scantor/connectors/go`, `scantor-go-check`, pre-seeded `GOMODCACHE`, ENV contract |
| tests runner (`scantor-test-runner:dev`, never pushed) | `tests/docker/Dockerfile` | Playwright 1.64.1 + dockerized DinD runner ([testing](testing.md)) |
| test fixtures server (`scantor-test-fixtures:dev`, never pushed) | `tests/docker/fixtures/Dockerfile` | fixture data sources (Tranco, CrUX, crux-cache), git repositories and a ntfy fake for the test stack |

Task images live in the master registry as `tasks/<taskId>:<revisionId>` and are always referenced by
digest (`tasks/<taskId>@sha256:…`). Build arg `SCANTOR_BASE` is the base image pinned by digest at build
time and recorded on the revision. Script images `scripts/<scriptId>:<packSha256>` exist only in the master's
Docker daemon and are never pushed ([scripts](scripts.md) §4). Bundle images exist on the master only under the
temporary tags `scantor-bundle/<uuid>:src|build` of a running bundle step; their public name
`localhost/scantor/<task>:<n>` is written only into the archive (§11.8).

### 4.4 Infrastructure services (master)

| Service | Image | Role |
|---|---|---|
| mongo | `mongo:9.0` | Single-node replica set `rs0` with keyFile (transactions for better-auth, change streams). Started with `--noscripting`, without a slow-operation log (`--slowOpSampleRate 0`) and with a bounded WiredTiger cache. App database `SCANTOR_MONGO_DB`. |
| rabbitmq | `rabbitmq:4.4-management` | vhost `scantor` (default queue type quorum), per-scan quorum queues, native delayed delivery for retries, memory and disk limits from env, `max_message_size` 4 MiB, the management plugin only (no unauthenticated Prometheus endpoint on `scantor-sandbox`). |
| rustfs | `rustfs/rustfs:1.0.3` | S3 API (bucket `SCANTOR_S3_BUCKET`, private) for snapshots, build logs, files, exports, uploads; console for admins. |
| registry | `registry:3.1.2` | CNCF distribution with native token auth (realm `${SCANTOR_PUBLIC_URL}/api/registry/token`, service `scantor-registry`, issuer `scantor`, JWKS from the shared volume), `REGISTRY_HTTP_SECRET` from the derived `http-secret` file, storage delete enabled (task deletion removes manifests; blobs are reclaimed by registry GC). |
| mongo-express | `mongo-express:1.0.2-20-alpine3.19` | Read-only DB browser, connected as the read-only analytics user (root only with `SCANTOR_MONGO_EXPRESS_READONLY=false`), bound to `SCANTOR_ADMIN_BIND_ADDRESS`, behind Traefik forwardAuth when Traefik is on ([deployment](deployment.md) §4.7). |
| traefik | `traefik:v3.7` | Optional (compose profile `traefik`): TLS termination, HTTP routers and TCP HostSNI routers (AMQPS, optional Mongo) on :443, forwardAuth for admin GUIs ([deployment](deployment.md)). |
| cloudflared | `cloudflare/cloudflared:2026.11.1` | Optional (compose profile `cloudflare-tunnel`): the tunnel. Connects outbound to Cloudflare (port 7844) with `SCANTOR_CLOUDFLARE_TUNNEL_TOKEN` (its only credential) and forwards the requests for the tunnel URL to `http://orchestrator:3000` and, with a second route, those for the disclaimer URL's host to `http://orchestrator:3002`; network `scantor-tunnel` only, which it shares with the orchestrator alone, no published ports ([deployment](deployment.md) §4.10, §10.2, §10.3). |
| node | scantor image, command `scantor node` | The built-in node daemon (Docker socket, `SCANTOR_NODE_BUILTIN=true`). |
| orchestrator | `scantor-orchestrator` | Docker socket (builds, helpers, editors, test runs, registry GC exec), all infra credentials; container ports 3000 (dashboard), 3001 (editor origin) and 3002 (disclaimer page, only while `SCANTOR_DISCLAIMER_URL` is set). Its attachment to `scantor` has `gw_priority: 1`, so its default route never uses `scantor-sandbox`, whose bridge carries the opt-out table (§6.1). |

The orchestrator connects with `SCANTOR_MONGO_URL` (host part, no credentials) as `SCANTOR_MONGO_USER` /
`SCANTOR_MONGO_PASSWORD` (database `SCANTOR_MONGO_DB`), the RabbitMQ admin user
`SCANTOR_RABBITMQ_USER` / `SCANTOR_RABBITMQ_PASSWORD` (AMQP on `SCANTOR_AMQP_INTERNAL_URL`, management API on
`SCANTOR_RABBITMQ_MANAGEMENT_URL`) and the RustFS root keys `SCANTOR_S3_ACCESS_KEY` / `SCANTOR_S3_SECRET_KEY`
(endpoint `SCANTOR_S3_INTERNAL_URL`). It calls the registry HTTP API itself at `http://registry:5000` (the
fixed service name on network `scantor`; never `localhost:${SCANTOR_REGISTRY_PORT}`, which inside the
orchestrator container is the container itself, and never `SCANTOR_REGISTRY_PUBLIC_HOST`) with tokens of its
`orchestrator` credential ([auth](auth.md) §10.4), for the manifest deletes of the `taskDelete` job and for
catalog access. Pushes go through the host Docker daemon to `localhost:${SCANTOR_REGISTRY_PORT}`
(§11.1). Service-side variables of the infrastructure images are defined in
[deployment](deployment.md).

### 4.5 Named volumes with fixed names

| Volume | Created by | Mounted into | Purpose |
|---|---|---|---|
| `scantor-workspaces` | orchestrator boot | editors (subpath `<userId>` at `/home/coder/workspace`, plus `groups/<groupId>` at `/home/coder/groups/<groupName>` per group of the user) and workspace helpers (one space's subpath); whole only into `init`/`purge` and `move` helpers; never into the orchestrator | personal workspaces (`<userId>/<taskName>/`, scripts `<userId>/.scripts/<scriptName>/`, staging `<userId>/.scantor-staging/`) and group workspaces (the same layout under `groups/<groupId>/`) |
| `scantor-editor-home` | orchestrator boot | editors (subpath `<userId>` at `/home/coder`); whole only into `init --user`/`purge --user` helpers | per-user editor home (settings, shell history, caches); groups have none |
| `scantor-editor-sockets` | compose | orchestrator (whole), each editor (subpath `<userId>`) | code-server unix sockets |
| `scantor-registry-auth` | compose | orchestrator (rw), registry (ro) | `jwks.json` and `http-secret` (both derived, rewritten at every boot) |
| data volumes | compose | mongo, rabbitmq, rustfs, registry | persistent state ([deployment](deployment.md) §5) |

Docker requires a volume subpath to exist before it can be mounted; the `init` helper creates the
`<userId>` directories (1000:1000, mode 0700) before a user's first helper or editor start, and `groups/<groupId>`
in `scantor-workspaces` before a group space's first helper or the first editor start of a member. `init --user` also
creates the empty directory `groups` in the user's editor home, the mountpoint of the editor's groups tmpfs (§7).

Every volume with persistent data (these two and the compose data volumes of the infrastructure services) can live
in a host directory instead, chosen per service with its `SCANTOR_*_DATA` variable ([deployment](deployment.md)
§5.1): compose mounts the directory, and the orchestrator creates `scantor-workspaces` and `scantor-editor-home`
bound to it, so the names above stay valid everywhere.

## 5. Repository layout

Flat layout; Go module at the repo root.

```
.
├── go.mod, go.sum              Go module github.com/lonetis/scantor (binary + internal packages)
├── embed.go                    package scantor: //go:embed of schemas/, scaffolds/, docs/guide/
├── Dockerfile                  image ghcr.io/lonetis/scantor (static binary + git, iptables, nftables)
├── docker-bake.hcl             the single image build definition (used by just, the test runner and CI)
├── cmd/scantor/                main package: cobra root command
├── internal/
│   ├── cli/                    CLI commands (cobra), output formats (-o json), exit codes
│   ├── node/                   node daemon: hello, assignments long-poll, container reconcile, status, netpol helper
│   │                           (egress deny chain, opt-out table), opt-out list fetch, node resolver manager and
│   │                           probe, daemon configuration and overrides, node metrics and the metrics helper's manager
│   ├── resolver/               the node resolver process (zdns, zmap/dns server, cache, guard); the only zdns importer
│   ├── hostmetrics/            the node metrics' /proc readers (prometheus/procfs) and the metrics helper's sample line
│   ├── runtime/                worker/local/describe/check/script/bundle runtime; shared types at the root,
│   │                           sub-packages bootstrap, amqpx, pool, runner, scheduler, worker, local, describe, check,
│   │                           pipeline, scerr, logtail, upload, canonical, dind, script, bundlerun ([runtime](runtime.md) §1.3)
│   ├── bundle/                 the bundle format: bundle info (schemas/bundle.schema.json), image and file names
│   ├── templates/              registry.go, core/ (interface, definitions), fetch/ (HTTP policy), one package per
│   │                           template (single, list, range, repeat, tranco, crux, cidr), templatestest/ (fakes)
│   ├── taskpipe/               pack, check-static (manifest + Dockerfile policy in taskpipe/dockerfile via the
│   │                           BuildKit parser), build, describe, check, push, local mode for dev run, script builds,
│   │                           the bundle step (derived image, `docker save` name rewrite, gzip)
│   ├── workspace/              workspace helper operations (init, extract, write-files, scaffold, git-*, commit, snapshot,
│   │                           move, ...) on personal and group workspaces
│   ├── protocol/               connector protocol message types and codec
│   ├── conformance/            connector conformance harness and testdata/<language>/<fixture>/ task folders
│   │                           (fixtures run in the language's base image)
│   ├── api/                    typed client and wire types for /api/* (user, /api/node, /api/runtime); transport policy
│   ├── manifest/               scantor.yaml and scantor-script.yaml parsing and validation
│   ├── languages/              schemas/languages.json loader
│   ├── schema/                 JSON Schema validation with defaults for the CLI (dev run configs)
│   ├── container/              moby client helpers: runtime injection, managed labels, hardening profile
│   ├── keys/                   HKDF derivation shared with the orchestrator (built-in node token; shared test vectors)
│   ├── redact/                 log redaction shared by CLI, node daemon and runtime (headers, token shapes)
│   ├── envconf/                shared parsers for the env value syntax of §10; one LoadConfig per component
│   ├── deps/                   tools.go (build tag `tools`): pins modules before their first import
│   └── version/                Version, Commit, ImagePrefix (set with -ldflags -X), ImageRef
├── connectors/
│   ├── python/                 Python connector (pydantic v2) + Dockerfile → scantor-base-python
│   ├── js/                     @scantor/connector (zod v4) for TS and JS + Dockerfile → scantor-base-js
│   └── go/                     Go connector (separate small module) + Dockerfile → scantor-base-go
│                               (each Dockerfile has its own Dockerfile.dockerignore, [development](development.md) §10)
├── scaffolds/{python,typescript,javascript,go}/   task starters (go.mod/go.sum stored as *.tmpl); python-script/ (script starter)
├── tasks/                      example tasks (echo, sleep, power, throws, files, origins, …); together they cover
│                               every language of schemas/languages.json and every template ([testing](testing.md))
├── schemas/
│   ├── task-manifest.schema.json
│   ├── script-manifest.schema.json
│   ├── describe.schema.json    describe output (revisions.description)
│   ├── bundle.schema.json      bundle info /scantor/bundle.json (allowlist, strict)
│   ├── languages.json          the language table
│   ├── managed-labels.json     managed label key set shared by Go internal/container and TS server/utils/labels.ts
│   ├── daemon-overrides.json   the overridable daemon configuration keys and their bounds (Go internal/node, TS zod)
│   ├── protocol/*.json         connector protocol message schemas
│   ├── messages/*.json         AMQP message bodies (analysis, result, attempt)
│   └── templates/<name>.json, <name>.fixtures.json
├── orchestrator/               Nuxt 4 + Nuxt UI 4 app
│   ├── app/                    UI (pages, components, composables)
│   ├── server/api/             REST routes, one file per method
│   ├── server/routes/          /mcp, /.well-known/*, dl/[...path].ts (/dl, the export links, §11.12)
│   ├── server/middleware/      request id, client IP and tunnel classification, security headers, refused tunnel
│   │                           prefixes, body caps, principal resolution
│   ├── server/plugins/         00.boot (foundation boot steps, §4.1), 10.components, 20–89 domain plugins (their
│   │                           boot steps and component tasks; 20.editor-listener on port 3001, 22.disclaimer on
│   │                           port 3002, 25.groups, 30.tasks, 35.scripts, 36.bundles, 40.scans, 45.opt-outs,
│   │                           50.results, 52.export-links, 60.nodes, 70.editor, 80.notifications), 99.start (runs
│   │                           the boot, starts SCANTOR_COMPONENTS), csp.ts (CSP render hook, [ui](ui.md) §13)
│   ├── server/services/        domain logic per area: scans, tasks, revisions, test-runs, analyses, exports,
│   │                           ingestor, reconciler, placement, nodes, runtime, registry, jobs, pipeline, helpers,
│   │                           editor, tools, query, metrics, mcp, notifications, scripts, script-runs,
│   │                           script-runtime, bundles, groups, disclaimer, opt-outs, … ([development](development.md) §7)
│   ├── server/utils/           config, errors, zod helpers, pagination, principal, operations, authz (ownership
│   │                           helpers by space), groups (memberships, membership hooks), spaces (policies per
│   │                           space), keys, secrets, redact, startup-guard, tunnel, mongo, s3, amqp, labels, boot,
│   │                           jobs, locks, event-sinks, …
│   ├── shared/                 types, zod request schemas and utilities shared by app and server
│   ├── test/                   vitest unit tests (paths mirror server/, [testing](testing.md) §1) and opt-in
│   │                           *.integration.test.ts
│   └── Dockerfile, Dockerfile.dockerignore
├── editor/                     Dockerfile (toolchain + editor stages), Dockerfile.dockerignore, extensions.txt,
│                               machine-settings.json, entrypoint.sh
├── traefik/dynamic/            Traefik file-provider directory, mounted at /etc/traefik/dynamic; empty by default
│                               (tests add a default certificate there, [deployment](deployment.md))
├── tests/                      dockerized Playwright suites and shared test data ([testing](testing.md) §2)
│   ├── api/, ui/, e2e/, mcp/, authz/, security/, chaos/   Playwright specs
│   ├── corpora/                shared data tables also read by Go and vitest unit tests (Dockerfile policy, tar-slip,
│   │                           paths, query injection, hostile labels, keys-vectors.json = shared HKDF vectors)
│   ├── fixtures/tasks/<name>/  test-only tasks
│   ├── fixtures/scripts/<name>/ test scripts
│   ├── docker/                 runner image, entrypoint, stack override, fixtures server
│   ├── scripts/                test-index, terminology, compose and .env.example lint (test-index.mjs,
│   │                           check-terms.mjs, lint-compose.mjs, lint-env.mjs)
│   └── FEATURES.md, TESTS.md
├── docs/                       internal docs (this file); linked from CLAUDE.md
│   └── guide/                  user guides (authoring per language, templates, manifest, scripts, errors & retries, CLI, MCP, remote nodes, bundles); linked from README
├── brand/                      logos, marks, favicons, README artwork and colors (brand/README.md), used in place by
│                               the README header and the orchestrator ([ui](ui.md) §1)
├── skills/                     thin agent skills
├── .claude-plugin/             marketplace.json (skills plugin); .mcp.json at the repo root
├── .devcontainer/              devcontainer.json (editor toolchain stage + docker-in-docker), post-create.sh
├── .github/workflows/          image builds (GHCR), release binaries, test suite
├── .github/scripts/            CI step scripts (free-disk-space.sh)
├── docker-compose.dev.yml      dev stack (hot reload)
├── docker-compose.prod.yml     prod stack (GHCR images)
├── docker-compose.tests.yml    dockerized test runner
├── justfile                    contributor recipes (every recipe runs its tools in containers)
├── scantor.sh                  docker shim for the CLI
├── .env.example                the only documentation of environment variables
├── README.md, CLAUDE.md
```

There is no `images/` directory: each Dockerfile lives with its component.

## 6. Networks and trust zones

### 6.1 Docker networks

```
                         Internet / LAN
                              │
              host ports bound to SCANTOR_BIND_ADDRESS / SCANTOR_ADMIN_BIND_ADDRESS
              (or Traefik :443 when the traefik profile is on; the tunnel publishes no port)
                              │
┌──────────────────────────── network: scantor (internal compose network) ─────────────────────────┐
│ orchestrator   mongo   rabbitmq   rustfs   registry   mongo-express   traefik   node (built-in)  │
│ orchestrator attachment with gw_priority 1: its default route never uses scantor-sandbox         │
│ NOT attached: cloudflared                                                                        │
└───────┬──────────────────────┬────────┬──────────────────────────────────────────────────────────┘
        │ (also attached)      │        │
┌───────▼──────────────────────▼────────▼────── network: scantor-sandbox ─────────────────────────┐
│ orchestrator (alias orchestrator)  rabbitmq (alias rabbitmq)  rustfs (alias rustfs)              │
│ master workers scantor-w-*      editors scantor-editor-*                                         │
│ NOT attached: mongo, mongo-express, registry, traefik, cloudflared, node daemon                  │
│ gateway :53 ◄── node resolver scantor-dns-* (host network; DNS of the master workers only)       │
│ bridge in the opt-out table (inet scantor_optout) of the built-in node                           │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
┌──── network: scantor-egress (created at orchestrator boot; bridge, enable_icc=false, no services) ┐
│ git workspace helpers (scantor-h-*)      test-run containers (scantor-t-*)                        │
│ bridge in the opt-out table of the built-in node (test runs wait for it in strict mode)           │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
┌──── network: scantor-scripts (compose network, internal: true; no route to the internet) ─────────┐
│ orchestrator (alias orchestrator)  rustfs (alias rustfs)   script-run containers (scantor-s-*)    │
│ NOT attached: mongo, rabbitmq, registry, traefik, cloudflared, node daemon, workers, editors      │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
┌──── network: scantor-tunnel (compose network, bridge with egress; only these two members) ────────┐
│ orchestrator (alias orchestrator)   cloudflared (profile cloudflare-tunnel; outbound to           │
│ Cloudflare's edge on port 7844, forwards the tunnel URL's requests to orchestrator:3000 and      │
│ the disclaimer host's requests to orchestrator:3002)                                             │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
  network none:  workspace helpers except git ops (scantor-h-*), describe/check containers (scantor-b-*)
  BuildKit RUN steps: the daemon's build network (egress deny list applies, the opt-out table does not)
  code-server: no network listener at all (unix socket in scantor-editor-sockets)

Remote node host:
┌──── network: scantor-workers (created by the node daemon; bridge, enable_icc=false) ─────────────┐
│ remote workers scantor-w-*  → outbound only to SCANTOR_PUBLIC_URL, AMQP/S3 public URLs, internet │
│ workers of different scans and users on one node cannot reach each other                         │
│ gateway :53 ◄── node resolver scantor-dns-* (host network; DNS of this network's workers only)   │
│ bridge in the opt-out table (inet scantor_optout) of the node                                    │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
  host network:  netpol helper (scantor-netpol-*, one-shot; egress deny chain and opt-out table),
                 node resolver (scantor-dns-*) and metrics helper (scantor-metrics-*; no port) on every node
```

Networks that scantor creates itself (`scantor-egress`, `scantor-workers`) carry the managed labels with
`scantor.kind=network`; nothing deletes them automatically. `scantor-scripts` is defined by the compose files
(`name: scantor-scripts`, `internal: true`), because two compose services join it; script-run containers join
only it, and the service-name aliases keep `SCANTOR_INTERNAL_URL` and `SCANTOR_S3_INTERNAL_URL` valid there. Script
builds keep internet access through BuildKit's build network ([scripts](scripts.md) §6.4). `scantor-tunnel` is a compose
network too (`name: scantor-tunnel`, not internal, because cloudflared needs egress): the routes of a remotely managed
tunnel live in the Cloudflare account, out of scantor's sight, so cloudflared shares a network with the orchestrator
alone and no route can reach the data stores, the admin GUIs or the built-in node ([deployment](deployment.md) §5).

Every node applies the egress deny list `SCANTOR_NODE_EGRESS_DENY` (cloud metadata ranges) with a one-shot
`NET_ADMIN` host-network helper on the `DOCKER-USER` chain. It is best effort: when it cannot be applied
the daemon logs a warning and reports `egressDenyApplied: false` ([nodes](nodes.md)).

The same helper (the netpol helper, `scantor node netpol-apply`, input on stdin) installs the opt-out table: the
nftables table `inet scantor_optout`, whose forward chain rejects every packet that enters from one of the node's
worker bridges (`scantor-workers` on a remote node; `scantor-sandbox` and `scantor-egress` on the built-in node) towards
a prefix of the blocklist, except conntrack replies, the node's exempt addresses (the master's endpoint hosts) and DNS
(port 53 only) to the host nameservers Docker's embedded DNS uses, with `icmpx admin-prohibited` ([nodes](nodes.md) §9.3; §11.11). The table matches bridges, not
containers, so editors on `scantor-sandbox` and test runs and git helpers on `scantor-egress` are covered too, while
BuildKit `RUN` steps, host-network containers (the node resolver, the metrics helper, the netpol helper itself) and the
host are not. The
orchestrator is attached to `scantor-sandbox` as well; its `scantor` attachment carries `gw_priority: 1`, so its own
outbound traffic (RIPEstat, the DNS lookups of the opt-out refresh, ntfy) leaves through `scantor` and never crosses the
table. The node resolver refuses the blocklist's domain names (NXDOMAIN with EDE 15, [nodes](nodes.md) §6.11.10).

Every node also runs a node resolver (D26, [nodes](nodes.md) §6.11): a host-network container bound only to port 53 of
its worker network's gateway, never to a wildcard address. Workers keep exactly one network and Docker's embedded DNS
(`127.0.0.11`), which still answers container and service names and forwards every other name to the resolver
(`HostConfig.Dns`), from the worker's own network namespace. That traffic is local delivery on the host (INPUT), so
`enable_icc=false` and `DOCKER-USER` do not apply to it, and the resolver answers only sources in the worker network's
subnets. The resolver's own queries leave from the host network, where the egress deny chain does not apply; its
server guard refuses the deny-list ranges and every private range itself, except for the host nameservers and the
upstream and root servers of the node's environment. Test-run, editor, git helper and script-run containers keep
Docker's DNS, so a task can resolve names differently in a test run than in a scan.

Every node also runs a metrics helper (D31, [nodes](nodes.md) §6.13) on the host network, because only there the
interface counters of the host are visible: it opens no socket at all, neither a listener nor a connection, and hands
its samples to the daemon through its container log.

### 6.2 Trust zones

| Zone | Members | Trusted with |
|---|---|---|
| **Z0 platform core** | orchestrator, mongo, rabbitmq (admin), rustfs (root keys), registry, built-in node daemon, its node resolver and its metrics helper | everything; both orchestrator and node daemon hold the host Docker socket (root on the master); the node resolver holds no credential, but it runs on the host network and answers the master workers' queries ([security](security.md) §6.23); the metrics helper holds no credential, capability or socket ([security](security.md) §6.28) |
| **Z1 admin tools** | mongo-express, RabbitMQ management, RustFS console, Traefik dashboard | admin-only via forwardAuth `scantor_tools` cookie plus their own credentials; bound to `SCANTOR_ADMIN_BIND_ADDRESS` without Traefik |
| **Z2 user code, master** | master workers, editors, test-run containers, script-run containers, describe/check containers, BuildKit RUN steps, workspace helpers | only their own scan's credentials (per-scan AMQP user, presigned URLs, worker token), their own run's script-run token, or the editor user's editor API key; never infra root credentials |
| **Z3 remote node** | remote node daemon, its node resolver, its metrics helper and its workers | a node sees everything about the scans placed on it (configs including secrets, worker tokens, per-scan AMQP credentials); only add nodes you trust like the master. Master admins can change the node's daemon overrides within what the node operator allows (`SCANTOR_NODE_OVERRIDES`, D27) |
| **Z4 users** | browsers, CLI, MCP clients, through the public URL or the tunnel URL | the resources of their spaces (their personal space and the spaces of their groups); admins everything |
| **Z5 anonymous visitors** | anyone who reaches the disclaimer URL (operators of scanned hosts, crawlers, attackers), through Traefik, the tunnel or the direct port | nothing: they read the published disclaimer page and submit opt-out requests, which stay `pending` until an admin decides; no principal, no cookie, no API, and no answer tells them whether a target is opted out or is a host of the master ([security](security.md) T26) |

Members of a group trust each other like collaborators on a shared repository: every member's editor mounts the
group workspace read-write as the same uid 1000, so code one member puts there runs in another member's editor, with
that member's editor key, once that member runs or trusts it ([security](security.md), [editor](editor.md)).

The tunnel (`cloudflared`) belongs to no zone that holds platform credentials: its only secret is its tunnel token,
and its requests are Z4 requests. It shares a network (`scantor-tunnel`) with the orchestrator only, so whatever its
routes in the Cloudflare account say, it reaches nothing else. The orchestrator trusts it for one thing, the
rightmost `X-Forwarded-For` entry (the client address Cloudflare's edge saw), and refuses every request from it whose
`Host` is not the tunnel host ([auth](auth.md) §4.3, §4.5). With only a disclaimer URL (no tunnel URL), every request
from it on the dashboard listener is 421, so a route to the wrong port never exposes the dashboard.

The text of opt-out requests (targets, name, email, message, user agent) is Z5 input: admins and their MCP agents read
it as untrusted data ([mcp](mcp.md) §4.6), and the values of opt-outs approved from it stay untrusted too.

### 6.3 Reachability

`net` = reachable at network level; `cred` = additionally requires credentials the source has; `–` = not
reachable.

| From ↓ / to → | orchestrator HTTP | mongo | rabbitmq AMQP | rabbitmq mgmt | rustfs S3 | registry | host Docker | internet |
|---|---|---|---|---|---|---|---|---|
| browser / CLI / MCP | public URL, user principal | – (opt-in TCP route, read-only user) | – | admin tools only | presigned GET only (public URL) | – | – | – |
| browser / CLI / MCP through the tunnel URL | tunnel URL (Cloudflare → `cloudflared`), user principal; machine, editor and tools prefixes and the export links (`/dl`) 404 (§11.9) | – | – | – | – (presigned URLs point at the public S3 URL) | – | – | – |
| download tool with an export link (wget, aria2c, `scantor exports download`) | public URL, `/dl/*` only, no principal: the link authenticates itself (§11.12) | – | – | – | presigned GET or HEAD the `/dl` redirect names (public S3 URL) | – | – | – |
| cloudflared | `orchestrator:3000` (forwards tunnel requests; no principal of its own) and `orchestrator:3002` (the disclaimer page) | – | – | – | – | – | – | outbound to Cloudflare |
| anonymous visitor | the disclaimer listener only (`orchestrator:3002` through Traefik's `disclaimer.<SCANTOR_DOMAIN>`, the tunnel or `SCANTOR_DISCLAIMER_PORT`): `GET /`, `POST /opt-out`; no principal | – | – | – | – | – | – | – |
| orchestrator | – | cred (app user + `scantor_query`) | cred (admin) | cred (admin) | cred (root keys) | cred (orchestrator credential) | socket | yes |
| built-in node daemon | `SCANTOR_INTERNAL_URL`, node principal | – | – | – | – | via host daemon at `localhost:${SCANTOR_REGISTRY_PORT}`, node principal | socket | via daemon (GHCR pulls) |
| master worker | `SCANTOR_INTERNAL_URL`, worker principal (`/api/runtime/*` only); the disclaimer listener answers its form POSTs 403 | – | cred (`scan-<scanId>`) | net only (untagged users get 401) | presigned PUT only | – | – | yes, minus deny list and opt-out list |
| editor | `SCANTOR_INTERNAL_URL`, its user's `editor` API key | – | net only | net only | net only | – | – | yes, minus opt-out list |
| test-run container | – | – | – | – | – | – | – | yes, minus deny list and opt-out list |
| script-run container | `SCANTOR_INTERNAL_URL`, script-run principal (`/api/script-runtime/*` only, peer in `scantor-scripts`) | – | – | – | presigned GET and UploadPart only (`SCANTOR_S3_INTERNAL_URL`) | – | – | – |
| git workspace helper | – | – | – | – | – | – | – | yes (https only), minus opt-out list |
| other workspace helpers, describe/check | – | – | – | – | – | – | – | – |
| remote node daemon | `SCANTOR_PUBLIC_URL`, node principal | – | – | – | – | `SCANTOR_REGISTRY_PUBLIC_HOST`, node principal | its local socket | yes |
| remote worker | `SCANTOR_PUBLIC_URL`, worker principal | – | cred via `SCANTOR_AMQP_PUBLIC_URL` | – | presigned PUT via `SCANTOR_S3_PUBLIC_URL` | – | – | yes, minus deny list and opt-out list |
| node resolver (built-in and remote) | – | – | – | – | – | – | – | DNS only (port 53, UDP and TCP): its upstream servers or, iterative, the authoritative servers, minus private ranges and the deny list (servers of the node's environment excepted; the opt-out table does not apply to the host network); the host nameservers for local names |
| metrics helper (built-in and remote) | – | – | – | – | – | – | – | – (host network, but it opens no socket; the daemon reads its samples from its log) |

Workers resolve names through their node's resolver: Docker's embedded DNS in the worker forwards every name it does
not know itself to the resolver at the worker network's gateway, port 53, which answers only sources in that network's
subnets ([nodes](nodes.md) §6.11). The resolver resolves the master's endpoint hosts (§8), the built-in local suffixes
and `SCANTOR_NODE_DNS_LOCAL_DOMAINS` through the host nameservers, so split-horizon names of the master keep working
(on a host without a usable nameserver they go to the mode's servers instead); everything else goes to its upstream
servers (mode `recursive`) or to the root and authoritative servers (mode `iterative`). With mode `disabled`, or while
the resolver is not `ready`, new workers keep Docker's DNS (the host's nameservers).

Host-published ports bind to `SCANTOR_BIND_ADDRESS` (dashboard `SCANTOR_PORT` → orchestrator container
port 3000, editor origin `SCANTOR_EDITOR_PORT` → orchestrator container port 3001, disclaimer page
`SCANTOR_DISCLAIMER_PORT` → orchestrator container port 3002, AMQP
`SCANTOR_AMQP_PORT`, S3 `SCANTOR_S3_PORT`, registry `SCANTOR_REGISTRY_PORT`) or to
`SCANTOR_ADMIN_BIND_ADDRESS` (mongo, mongo-express, RabbitMQ management, RustFS console).
`SCANTOR_BIND_ADDRESS` must include loopback, because the master's host Docker daemon pushes to and pulls
from `localhost:${SCANTOR_REGISTRY_PORT}`. With Traefik, public traffic enters only through :443
([deployment](deployment.md) §1); the Traefik editor router targets container port 3001 and the Traefik disclaimer
router (`disclaimer.<SCANTOR_DOMAIN>`) container port 3002. The dashboard listener answers 421 for the editor host and
for the disclaimer host name, the editor listener answers 421 for every other host, and the disclaimer listener for
every host name but the disclaimer URL's (ports ignored). With a tunnel URL, the dashboard listener also answers 421
for the tunnel host from any peer but `cloudflared`, and for any other host from `cloudflared`; with only a disclaimer
URL, for every request from `cloudflared` ([auth](auth.md) §4.5). The tunnel adds no published port, and its routes
target `orchestrator:3000` and `orchestrator:3002` directly, never Traefik, whose entrypoints overwrite
`X-Forwarded-For` ([deployment](deployment.md) §10.2, §10.3).

Remote transport must be TLS unless every resolved address of the host is loopback, RFC 1918, CGNAT
(`100.64.0.0/10`, private overlays such as WireGuard/Tailscale) or IPv6 ULA (`fc00::/7`), or
`SCANTOR_ALLOW_INSECURE_TRANSPORT=true`; the check runs on the actual peer address. A custom CA is
supplied with `SCANTOR_CA_CERT` ([nodes](nodes.md) §11).

## 7. Container inventory

Every container scantor creates gets managed labels from one function (Go `internal/container`
`ManagedLabels()`, TS `server/utils/labels.ts` `managedLabels()`, both reading the key set from
`schemas/managed-labels.json`), which override image labels: `traefik.enable=false`,
`com.docker.compose.project=scantor-managed`, `com.docker.compose.service=`, `scantor.managed=true`,
`scantor.kind=<kind>` (the container kinds below, plus `network` for the networks scantor creates, §6.1) and
identity labels (`scantor.worker`, `scantor.scan`, `scantor.user` (the creator of a worker's scan, a test run or a
script run, the user of an editor, the acting user of a helper), `scantor.node`,
`scantor.spec-hash`, `scantor.op` on helpers, and `scantor.script-run` on script-run containers). Static validation rejects image `LABEL` keys matching
`^(traefik\.|com\.docker\.compose\.|scantor\.)` and keys containing `$`; a post-build check applies the same
pattern to inherited labels ([security](security.md) §6.1). Containers are identified only by labels
scantor set **and** their name prefix.

| Kind (`scantor.kind`) | Name | Created by | Image | User / privileges | Network |
|---|---|---|---|---|---|
| `worker` | `scantor-w-<workerId>` | node daemon | task image by digest + injected runtime | image user; worker hardening profile ([nodes](nodes.md) §6.3) | `scantor-sandbox` (built-in) / `scantor-workers` (remote) |
| `helper` | `scantor-h-<uuid>` | workspace helper runner | scantor image | 1000:1000, `CapDrop ALL`, read-only rootfs, one space's subpath of `scantor-workspaces` only (`<userId>` or `groups/<groupId>`; `list`/`read --archive`: no volume). `prepare` and `init`/`purge --user`: the whole `scantor-workspaces` and `scantor-editor-home` volumes; `init`/`purge --group` and `move`: the whole `scantor-workspaces` volume only. `init` and `purge` (1000:1000, no capabilities) create or remove one validated `<userId>` or `groups/<groupId>` directory, `move` (1000:1000, no capabilities) renames one folder between two validated spaces without following symlinks, and `prepare` (0:0 with `CapAdd` `CHOWN`, `FOWNER`, once per orchestrator process) gives the two volume roots to 1000:1000; none reads content | none; `scantor-egress` for `git-clone`/`git-pull` |
| `build` | `scantor-b-<uuid>` | task pipeline (describe/check); runtime-binary extraction ([tasks](tasks.md) §9.6: created, never started, removed after `CopyFromContainer`) | task or draft image + injected runtime; the scantor image for extraction | worker hardening profile, never privileged | none |
| `testRun` | `scantor-t-<testRunId>` | jobs runner (`testRun`) | draft image + injected runtime | worker hardening profile, never privileged | `scantor-egress` |
| `scriptRun` | `scantor-s-<scriptRunId>` | jobs runner (`scriptRun`) | local script image by id + injected runtime (`runtime script`) | image user; `CapDrop ALL`, no `CapAdd`, `no-new-privileges`, `Init`, `PidsLimit 4096`, memory + 256 MiB, `OomScoreAdj 1000`, `local` logs 5 × 50 MiB, restart policy `no`, no mounts, never privileged ([scripts](scripts.md) §6.4) | `scantor-scripts` |
| `editor` | `scantor-editor-<userId>` | editor manager | scantor-editor | 1000:1000, `CapDrop ALL`, read-only rootfs, no Docker socket; the personal workspace, and a root-owned tmpfs `/home/coder/groups` holding one subpath mount `groups/<groupId>` per group of the user at the start ([editor](editor.md) §4) | `scantor-sandbox` |
| `egressHelper` | `scantor-netpol-<nodeId>` | node daemon (one-shot; the netpol helper: `scantor node netpol-apply` applies the egress deny chain and the opt-out table from one JSON document on its stdin) | the daemon's own scantor image | 0:0, `CapDrop ALL` + `CapAdd` `NET_ADMIN`, `NET_RAW`, read-only rootfs; tmpfs `/run`, bind `/run/xtables.lock` when present, `local` logs 1 MiB, `UsernsMode host` only under userns-remap ([nodes](nodes.md) §9) | host |
| `resolver` | `scantor-dns-<nodeId>-<hash12>` (first 12 hex digits of its spec hash, label `scantor.spec-hash`) | node daemon (long-running, one per node; two only during a replacement) | the daemon's own scantor image (`scantor node resolver serve`) | 0:0, `CapDrop ALL` + `CapAdd` `NET_BIND_SERVICE`, `no-new-privileges`, read-only rootfs, tmpfs `/run`, memory 2 × cache + 768 MiB, `PidsLimit 1024`, restart policy `no` (the daemon restarts it), `UsernsMode host` only under userns-remap, no mounts ([nodes](nodes.md) §6.11) | host, bound only to `<worker network gateway>:53` |
| `resolverProbe` | `scantor-dnsprobe-<nodeId>` | node daemon (one-shot) | the daemon's own scantor image (`scantor node resolver probe`) | 65534:65534, `CapDrop ALL`, `no-new-privileges`, read-only rootfs, 64 MiB, `PidsLimit 128`, `local` logs 1 MiB | the worker network (`HostConfig.Dns` = the gateway: the workers' path) |
| `metrics` | `scantor-metrics-<nodeId>` (label `scantor.spec-hash`) | node daemon (long-running, one per node; removed when the daemon stops) | the daemon's own scantor image (`scantor node metrics serve`) | 65534:65534, `CapDrop ALL` and no `CapAdd`, `no-new-privileges`, read-only rootfs, tmpfs `/run`, 64 MiB = swap, `PidsLimit 64`, `GOMAXPROCS=1`, restart policy `no` (the daemon restarts it), `local` logs 2 × 1 MiB (the daemon reads its samples there), `UsernsMode host` only under userns-remap, no mounts, no ports ([nodes](nodes.md) §6.13) | host (no socket) |

Healthchecks: every long-running container has one. Compose services define theirs in the compose files
(`lint-compose` fails on a service without one, [deployment](deployment.md)); workers, test runs and script runs run
the injected runtime's `scantor runtime healthcheck` against its heartbeat file ([runtime](runtime.md) §5.3), bundle
images declare the same check in their image config ([tasks](tasks.md) §9.11), editors probe code-server's `/healthz`
([editor](editor.md) §4), the node resolver runs `scantor node resolver healthcheck`
(`container.ResolverHealthcheck`: a fresh state file, a bound listener and a passing upstream check; its output is the
resolver's stats line, [nodes](nodes.md) §6.11), and the metrics helper `scantor node metrics healthcheck`
(`container.MetricsHealthcheck`: a fresh state file with counters; its output is the helper's sample line, [nodes](nodes.md)
§6.13). The one-shot `build` and `resolverProbe` containers set `NONE`, so a
task image's `HEALTHCHECK` never runs; helpers and the netpol helper use the scantor image, which declares none.
Health is informational, reported by Docker only, and no component restarts a container because of it, with one
exception: the node resolver. Its health gates its blue/green replacement and whether new workers use it, and the
daemon restarts a resolver that stays unhealthy for reasons other than its upstream servers or a bind error.

Test-only containers: the test suite and `just test-go-integration` create containers named
`scantor-test-*` with the label `scantor.test=true` (dev tooling uses `scantor.dev=true`). They are swept by
the test runner's cleanup phase and by `just prune` ([testing](testing.md) §7.4,
[development](development.md) §4), never by the orchestrator or node daemons.

## 8. Endpoint profiles

The orchestrator computes every URL handed to a node or worker from the node's `endpointProfile`.
Presigned S3 URLs are signed for the profile's S3 endpoint (presigning is offline; the Host header must
reach RustFS unchanged).

| Purpose | `internal` (built-in node) | `public` (remote nodes) |
|---|---|---|
| Orchestrator API for daemon and runtime (`SCANTOR_URL` in worker env) | `SCANTOR_INTERNAL_URL` | `SCANTOR_PUBLIC_URL` |
| AMQP for workers (`bootstrap.amqp.url`) | `SCANTOR_AMQP_INTERNAL_URL` | `SCANTOR_AMQP_PUBLIC_URL` |
| S3 for presigned PUT | `SCANTOR_S3_INTERNAL_URL` | `SCANTOR_S3_PUBLIC_URL` |
| Registry host in image refs (daemon side) | `localhost:${SCANTOR_REGISTRY_PORT}` | `SCANTOR_REGISTRY_PUBLIC_HOST` |
| Registry token realm (fixed in registry config) | `${SCANTOR_PUBLIC_URL}/api/registry/token` | same |

The hello response carries `config.endpointHosts` ([api](api.md) §7.1): the sorted, unique host names (no IP literals)
of every URL the orchestrator hands to the node's workers for its profile, namely the worker `SCANTOR_URL`, the AMQP
URL, the S3 URL and the template data sources (`SCANTOR_TRANCO_URL`, `SCANTOR_CRUX_URL`, `SCANTOR_CRUX_CACHE_URL`).
One helper next to the endpoint-profile helpers computes them. The node resolver resolves exactly these names, plus
the host of the daemon's own `SCANTOR_URL`, through the host nameservers, so a master or a data-source mirror that
only internal DNS knows stays reachable for the workers whatever the resolver's mode, as long as the node host has a
usable nameserver ([nodes](nodes.md) §6.11.6).

Browsers always receive public URLs (`SCANTOR_PUBLIC_URL`, `SCANTOR_EDITOR_URL`, `SCANTOR_S3_PUBLIC_URL`),
with one exception: a tunnel request gets the tunnel URL as its own origin for the MCP resource and `mcpUrl`, the
OAuth issuer, passkeys and the CLI and MCP snippets of the UI (§11.9). The editor origin and presigned S3 URLs are
never usable through the tunnel, and nodes and workers never use the tunnel URL: the profiles above have no tunnel
column, and the registry token realm, node join commands, the setup link and notification links stay on
`SCANTOR_PUBLIC_URL`. The editor and the CLI inside it use `SCANTOR_INTERNAL_URL`. Script-run containers always use
the internal profile: `SCANTOR_INTERNAL_URL` and presigned URLs of `SCANTOR_S3_INTERNAL_URL` ([scripts](scripts.md) §9).
The disclaimer URL is handed to task code unchanged on every profile (bootstrap `disclaimer`, §11.11): it names the
master's public page for the operators of scanned hosts and is never an endpoint that nodes or workers call.
Export links always name `SCANTOR_PUBLIC_URL`, also when `getExportLinks` answers a tunnel request (`/dl` is refused
through the tunnel), and every `/dl` answer redirects to a presigned URL of `SCANTOR_S3_PUBLIC_URL`, so a download tool
needs both; the redirect target's origin is `ExportLinks.filesOrigin`, which clients may pin (§11.12).

## 9. Identity, credentials and key derivation

Summary; the full model is in [auth](auth.md) and [security](security.md).

| Principal | Presented as | Accepted on | Stored |
|---|---|---|---|
| user / session | cookie `scantor.session_token` (`__Secure-scantor.session_token` on https origins); host-only, so browsers keep a session on the origin it was signed in on (public URL or tunnel URL); the server does not bind it to that origin | `/api/*` except machine prefixes; mutations need an `Origin` trusted for the request's own origin | better-auth `session` |
| user / API key | `x-api-key` or `Authorization: Bearer` with `sk_scantor_…` (configId `default`) or `sk_scantor_editor_…` (configId `editor`, never admin power) | same as session, and `/mcp`; rejected on `/api/auth/*` | better-auth `apikey` (hashed) |
| user / MCP | `/mcp` accepts OAuth access tokens (audience `<origin>/mcp` of the origin that issued them, public URL or tunnel URL; never valid on the other) and API keys. Each tool call reaches the REST API with header `x-scantor-internal-auth: sic_…`: single use, 60 s, accepted only from loopback peers and bound to one method + path | same as session; MCP level-filtered | memory |
| node | `Authorization: Bearer snt_…`; Basic `node:snt_…` on the registry token endpoint | `/api/node/*`, `/api/registry/token` | `nodes.tokenHash` (SHA-256) |
| worker | `Authorization: Bearer swt_<workerId>.<mac>` | `/api/runtime/*` | nothing (HMAC-derived) |
| script run | `Authorization: Bearer ssr_<scriptRunId>.<mac>`, valid only while the run is `running` | `/api/script-runtime/*`, and only from a socket peer in `scantor-scripts` | nothing (HMAC-derived) |
| registry orchestrator credential | Basic `orchestrator:<derived>` | `/api/registry/token` | nothing (HKDF-derived) |
| tools | cookie `scantor_tools` (HS256 JWT, `Domain=SCANTOR_DOMAIN`) | `/api/tools/forward-auth` | nothing |
| setup | header `X-Scantor-Setup-Token: sst_…` | `/api/setup/*` mutations | memory (regenerated per boot) |
| editor | cookie `scantor_editor=v1.<userId>.<editorStartedAtMs>.<expiresAtMs>.<mac>` (host-only on the editor origin, 12 h, bound to `editors.startedAt`, [editor](editor.md) §8.4), obtained with a single-use one-time code `sec_` + base64url(32 random bytes), valid 60 s | editor listener only | nothing (HMAC-signed); one-time codes in memory |
| export link (no principal) | the path segment `sdl_<48 base64url>` of `/dl/<exportId>/…`, naming its user and link epoch under a 128-bit MAC (§11.12) | `/dl/*` only; never on `/api/*` | nothing (HMAC-derived, minted per `getExportLinks` call); the epoch on the export (`linkEpoch`) |

MCP OAuth access tokens are never accepted on `/api/*`; requests to `/api/auth/*` that carry an API key are
rejected with 401, so a key can never become a better-auth session ([auth](auth.md) §5.2).

All internal keys derive from `SCANTOR_SECRET`:
`key(label) = HKDF-SHA256(ikm = UTF-8(SCANTOR_SECRET), salt = UTF-8("scantor-v1"), info = UTF-8(label), L = 32 bytes)`.
TS (orchestrator) and Go (`internal/keys`) implement exactly this function.

| Label | Used for |
|---|---|
| `better-auth` | better-auth `secret` (hex-encoded) |
| `registry-signing` | ES256 registry token signing key: P-256 private scalar `d = (k mod (n − 1)) + 1`, with `k` the 32-byte HKDF output read as a big-endian integer and `n` the order of P-256; JWKS `kid` = `scantor-` + first 16 hex chars of SHA-256 of the uncompressed public point |
| `registry-push` | password of the registry `orchestrator` credential (base64url); handed to `scantor task build --push`, and to `scantor task bundle` to pull a revision image again, as `SCANTOR_REGISTRY_PUSH_PASSWORD` (§10) |
| `registry-http` | `REGISTRY_HTTP_SECRET` of the registry (hex), written to `scantor-registry-auth/http-secret` and exported by the registry's wrapper entrypoint |
| `worker-token` | `swt_<workerId>.base64url(HMAC-SHA256(key, workerId + "\n" + scanId + "\n" + role + "\n" + nodeId))` |
| `script-run-token` | `ssr_<scriptRunId>.base64url(HMAC-SHA256(key, scriptRunId + "\n" + scriptId + "\n" + userId))` |
| `export-link` | export link tokens `sdl_` + base64url(userId (16 bytes) ‖ epoch (uint32 big-endian) ‖ the first 16 bytes of HMAC-SHA256(key, `"export-link/v1\n" + exportId + "\n" + userId + "\n" + epoch`)); a token minted with admin power (by a principal with `isAdmin`) MACs `"export-link-admin/v1\n" + …` instead, with the same grammar, so the token records the minting principal's admin power; and file seals base64url(executionId (16 bytes)) ‖ base64url(the first 16 bytes of HMAC-SHA256(key, `"export-file/v1\n" + exportId + "\n" + seq + "\n" + executionId + "\n" + fileId + "\n" + safeName`)) (§11.12) |
| `amqp` | per-scan RabbitMQ password `base64url(HMAC-SHA256(key, scanId))` |
| `credentials` | AES-256-GCM encryption of git credentials and ntfy access tokens |
| `config-secrets` | AES-256-GCM encryption of `writeOnly` task/scan config values and of script-run secrets (AAD `scriptRuns:<id>:secrets`) |
| `tools-cookie` | HS256 key of the `scantor_tools` JWT |
| `editor-cookie` | HMAC key of the `scantor_editor` cookie |
| `builtin-node` | built-in node token `snt_` + base64url(key) |
| `mongo-query` | password of the read-only MongoDB user `scantor_query` (base64url) |

TS (`server/utils/keys.ts`) and Go (`internal/keys`) are tested against the shared vectors in
`tests/corpora/keys-vectors.json` (raw HKDF outputs plus every derived credential format, [auth](auth.md)
§3).

Changing `SCANTOR_SECRET` invalidates sessions, MCP OAuth tokens (undecryptable `jwks` keys are deleted at
boot), worker tokens, script-run tokens, the registry signing key and HTTP secret (restart the registry), the tools and editor
cookies, the built-in node token, every export link and the file seals in the download lists of existing parquet
exports (their files answer 404 at `/dl` until the export is created again), and every encrypted git credential, ntfy
access token, config secret and script-run secret (API keys and node tokens are stored as hashes and survive); it is a
disaster-recovery operation ([security](security.md) §10).

## 10. Configuration conventions

- Every variable is documented with its default only in `.env.example`; docs name variables but never
  document their defaults. Dev secrets end in `-insecure-dev`; `just init` replaces them with random values.
  CLI variables (credentials and mode selectors) have their own CLI section, which also lists by name the
  other variables the CLI reads (a dotenv key appears once, in its primary section), and test-only
  `SCANTOR_TEST_*` variables have a Tests section there (`SCANTOR_TEST_RUN_*` are settings of the test-run
  feature, i.e. platform configuration, not test-only variables).
  Internal contract variables that scantor sets for its own children (`SCANTOR_WORKER_TOKEN`, `SCANTOR_DIND`,
  `SCANTOR_REGISTRY_PUSH_PASSWORD`, `SCANTOR_SCRIPT_TOKEN`) and the base-image ENV contract (`SCANTOR_SCRIPT_CMD` and
  its siblings, [tasks](tasks.md) §4.2) are not configuration and are never set in `.env`. The
  `docker-bake.hcl` build arguments (`IMAGE_PREFIX`, `IMAGE_TAG`, `VERSION`, `COMMIT`) are not runtime
  configuration either and are documented only in [development](development.md).
- Booleans: `true` / `false`. Lists: comma-separated, whitespace trimmed, empty entries dropped.
- Durations: Go duration syntax (`500ms`, `30s`, `15m`, `24h`), parsed identically by TS and Go. Retention
  periods that map onto TTL indexes or S3 lifecycle rules are whole days in `*_DAYS` integer variables;
  every other time value is a duration (never an integer `*_MS` variable).
- Byte sizes: a non-negative integer with an optional binary suffix `KiB`, `MiB`, `GiB`, `TiB`.
- Invalid values for security-relevant variables abort startup; other invalid values log a warning and fall
  back to the default.
- Two exceptions to environment-only configuration exist. **Daemon overrides** (D27): an admin sets them through
  the API for one running node daemon instance, they reach it with its assignments and end when that instance
  stops, and nothing persists them on the node. They replace only the keys of `schemas/daemon-overrides.json`,
  within the environment bounds, and only those the node operator allows with `SCANTOR_NODE_OVERRIDES`
  ([nodes](nodes.md) §6.12). **Admin-managed instance data** (D29): the disclaimer content (whether the page is
  enabled, its format, title and content) and the opt-out list live in MongoDB and change only through the API
  (dashboard, CLI, MCP), like users, groups and nodes. Everything that shapes the deployment stays in the
  environment: the disclaimer URL, the enforcement mode, the DNS servers and the RIPEstat URL of the opt-out
  refresh, the request retention and the submission limit. `.env.example` stays the only documentation of every
  default.
- The orchestrator reads variables only in `server/utils/config.ts`; each Go component has exactly one
  `LoadConfig` built on `internal/envconf`. No other code reads the environment.
- Which variables each Go role reads:

| Role | Variables |
|---|---|
| CLI | credentials `SCANTOR_URL`, `SCANTOR_TOKEN` (the only credential source: no login command, no credentials file); `SCANTOR_CA_CERT` (custom CA for `SCANTOR_URL`); mode selectors `SCANTOR_DEV_MODE` (`local`\|`remote`), `SCANTOR_WORKSPACE` (set in the editor: inside this tree `scantor push` only publishes) and `SCANTOR_GROUP_WORKSPACES` (set in the editor: below it, `<group>/<task>` and `<group>/.scripts/<name>` are the folders of the group's task `<group>/<task>` and script `<group>/<name>`, on which `push`, `dev run` and `scripts run` act); for local builds and runs (`validate`, `dev run`, `dev debug`) the optional overrides `SCANTOR_TRANCO_URL`, `SCANTOR_CRUX_URL`, `SCANTOR_CRUX_CACHE_URL` (template data sources), `SCANTOR_DISCLAIMER_URL` (handed to task code by `dev run`, §11.11), `SCANTOR_IMAGE_PREFIX` + `SCANTOR_IMAGE_TAG` (image references, §4.2) and `SCANTOR_MAX_WORKERS_PER_SCAN`, `SCANTOR_MAX_PROCESSES_PER_WORKER` (manifest rule M8, [tasks](tasks.md) §3.2). The CLI section of `.env.example` lists them all |
| task pipeline (`scantor task …`, `scantor script build`, `scantor templates …`) | the CLI overrides above plus the pipeline limits of [tasks](tasks.md) §9.10, `SCANTOR_PUBLIC_URL` and `SCANTOR_REGISTRY_PUBLIC_HOST` (registry hosts rejected by Dockerfile rule D5, [tasks](tasks.md) §8.2; a native CLI leaves them unset and the server re-checks on publish) and, for `build --push` and for the pull of `bundle --pull` only, `SCANTOR_REGISTRY_PUSH_PASSWORD`: the derived password of the registry `orchestrator` credential (HKDF label `registry-push`, §9), which the bundle step sends only to the registry host of `--pull` and never writes into an image. The subprocess never receives `SCANTOR_SECRET` (least privilege). `SCANTOR_REGISTRY_PUSH_PASSWORD` is an internal contract set only by the orchestrator, like `SCANTOR_WORKER_TOKEN`, and is not configuration. The orchestrator passes its own values to every subprocess; a native CLI leaves them unset and the binary uses compiled-in defaults equal to the `.env.example` defaults |
| node daemon | `SCANTOR_URL`, `SCANTOR_NODE_TOKEN` or (built-in node) `SCANTOR_NODE_BUILTIN=true` + `SCANTOR_SECRET`, the daemon variables of [nodes](nodes.md) §2 (`SCANTOR_NODE_MAX_WORKERS`, `_DIND`, `_EGRESS_DENY`, `_PIDS_LIMIT`, `_SHM_SIZE`, `_NOFILE`, `_WORKER_LOG_MAX_SIZE`, `_WORKER_LOG_MAX_FILES`, `_IMAGE_RETENTION`, `_PULL_TIMEOUT`, the node resolver's `SCANTOR_NODE_DNS_MODE`, `_DNS_UPSTREAMS`, `_DNS_ROOT_SERVERS`, `_DNS_LOCAL_DOMAINS`, `_DNS_CACHE_SIZE`, `_DNS_MAX_LOOKUPS`, `_DNS_UPSTREAM_QPS`, `_DNS_AUTHORITATIVE_QPS`, `SCANTOR_NODE_OVERRIDES` and `SCANTOR_NODE_METRICS_HELPER`; `SCANTOR_NODE_OFFLINE_AFTER`, `_STATUS_INTERVAL`, `_ASSIGNMENTS_WAIT` and `_MIN_FREE_DISK` are orchestrator variables delivered in the hello `config`), `SCANTOR_CA_CERT`, `SCANTOR_ALLOW_INSECURE_TRANSPORT`, `SCANTOR_LOG_LEVEL`, `SCANTOR_LOG_FORMAT` ([nodes](nodes.md) §2); everything else comes from the hello response and the assignments, which also carry the daemon overrides (D27). The node resolver reads no `SCANTOR_*` variable: the daemon passes its whole configuration (log level and format included) as `--config`, and its container environment holds only `GOMAXPROCS` and `GOMEMLIMIT` ([nodes](nodes.md) §6.11); the metrics helper reads none either: its flags name the node and its spec, and its environment holds only `GOMAXPROCS` ([nodes](nodes.md) §6.13) |
| export writer (`scantor exports write-parquet`) | no `SCANTOR_*` variable: every bound (row groups, schema limits, line length) and the schema snapshot arrive in its header, and its whole environment is a fixed `PATH`, `HOME=/tmp`, `GOMEMLIMIT` (`SCANTOR_EXPORT_PARQUET_WRITER_MEMORY`, read by the orchestrator) and `GOMAXPROCS=2`; it never receives `SCANTOR_SECRET`, S3 or MongoDB credentials or a derived key, because it neither signs nor links (§11.12) |
| runtime | only what the node daemon puts into the worker environment (`SCANTOR_URL`, `SCANTOR_WORKER_TOKEN`, optional `SCANTOR_CA_CERT` and `SCANTOR_ALLOW_INSECURE_TRANSPORT`, and `SCANTOR_DIND=1` on DinD workers) plus the base-image ENV contract; everything else comes from `/api/runtime/bootstrap` (worker mode) or the local spec (local mode). Script mode reads only `SCANTOR_SCRIPT_CMD` and passes the container environment (`SCANTOR_URL`, `SCANTOR_SCRIPT_TOKEN`) unchanged to the script. Bundle mode reads its configuration from `/scantor/bundle.json` and its flags, plus the optional `SCANTOR_TRANCO_URL`, `SCANTOR_CRUX_URL`, `SCANTOR_CRUX_CACHE_URL`, `SCANTOR_DISCLAIMER_URL` and `SCANTOR_CA_CERT` that a recipient passes with `docker run -e` ([runtime](runtime.md) §3.2). In worker, local and bundle mode the runtime sets `SCANTOR_DISCLAIMER_URL` on its connector processes from the bootstrap, the local spec or that variable, and removes an image's own value when there is none (§11.11) |

## 11. Flows

Route names refer to [api](api.md); collections and states refer to [data model](data-model.md); queue
objects refer to [queue](queue.md).

### 11.1 Authoring → workspace → test run → revision publish

```
 scaffold ─┐
 git import ┼──► workspace/<space>/<taskName>/ ──► test run (draft image, local mode) ──► publish ──► revision ready
 upload/push┘          ▲ editor / MCP file tools / CLI push        (<space> = <userId> or groups/<groupId>)
```

Every create takes an optional `group` (body field, or `?group=` on uploads): omitted or null is the caller's
personal space, a group must be one the caller is a member of (admins: any group). Task names are unique per space,
and every later step works on the workspace of the task's space on behalf of the acting user (§11.10).

1. **Create from scaffold** (UI wizard, MCP `create_task`, `POST /api/tasks {name, language, template, group?}`):
   the API inserts the `tasks` doc (`source.kind=scaffold`) into the target space and runs helpers `init` (once per
   space) and `scantor workspace scaffold --task <n> --language <l> --template <t> [--description <d>]`, which
   renders the embedded scaffold into `<space>/<name>/` and returns the workspace summary. The response includes
   the cached workspace pack hash.
2. **Import from git** (`POST /api/tasks/import-git {url, ref, path, credentialId?, select?, group?}`; the credential
   must be one of the target space, and so must a stored credential at every later pull): https only,
   no userinfo, private/loopback hosts rejected (and the validated address pinned) unless
   `SCANTOR_GIT_ALLOW_PRIVATE=true`. Helper `git-clone` on `scantor-egress` fetches shallow into
   `<space>/.scantor-staging/<id>` (no submodules, hooks or redirects; the token passed only via
   `GIT_CONFIG_*` env) and lists every `scantor.yaml` under `path`. One valid manifest → imported; several →
   returned as candidates until `select` is given. Each selected folder is moved in with `commit --from
   <path> --expect absent`; the task records `source.git {url, ref, path, credentialId?, commit,
   packSha256, pulledAt}` and `workspace.lastSyncSha256 = packSha256`. **Pull**
   (`POST /api/tasks/{task}/git/pull`, helper `git-pull`) is fast-forward only: 409 `gitDiverged` when the
   workspace hash differs from `source.git.packSha256` (local changes since the last import/pull) or the
   remote history is not a fast-forward, unless `force`. Otherwise `commit` replaces the folder and
   `source.git.{commit, packSha256, pulledAt}` and `workspace.lastSyncSha256` are updated. Pull never
   publishes ([tasks](tasks.md) §14, [editor](editor.md) §9.7).
3. **Upload / push** (`POST /api/tasks/upload?group=`, CLI `scantor push [--group <g>]`): the target space is
   resolved before the body is read. The tar.gz streams (cap
   `SCANTOR_TASK_MAX_PACK_BYTES`) into helper `extract`, which extracts into a staging directory and enforces
   the archive rules (no absolute paths, `..`, NUL, backslashes; regular files and directories only; at
   most `SCANTOR_TASK_MAX_FILES` files, `SCANTOR_TASK_MAX_BYTES` uncompressed and
   `SCANTOR_WORKSPACE_MAX_BYTES` per workspace) and reports the manifest. The task is found or created by
   manifest `name` in the target space; a new task of a group space never replaces a folder of that name that no
   task owns (`commit --expect absent`, else 409 `workspaceDirty` unless `force=true`). Conflict rule ([tasks](tasks.md) §13): there is **no conflict** when the task folder does
   not exist, or when the current workspace hash equals the uploaded hash, `latestRevision.packSha256` (any
   state) or `tasks.workspace.lastSyncSha256`; otherwise the call fails with 409 `workspaceDirty` unless
   `force=true`. Helper `commit --expect <current hash>` then replaces the folder atomically (a concurrent
   edit between check and commit still fails), `workspace.lastSyncSha256` becomes the uploaded hash, and a
   revision is published unless `publish=false`. Inside the editor, `scantor push` detects
   `SCANTOR_WORKSPACE` (or, for a group's folder, `SCANTOR_GROUP_WORKSPACES`) and only publishes. After an
   upload the CLI addresses the task by its id, never by its bare name, so a same-named task of another space is
   never hit.
4. **Edit**: in the editor (code-server behind the editor listener on `SCANTOR_EDITOR_URL`, workspace
   mounted read-write), through MCP/REST file routes (`writeTaskFiles`, `deleteTaskFile`; helpers
   `write-files`/`delete-files`), or locally followed by push. Editor and file-route writes never change
   `lastSyncSha256`. The UI shows "unpublished changes" when the workspace pack hash differs from
   `latestRevision.packSha256` (the last published content, whatever its build outcome).
5. **Test run** (`POST /api/tasks/{task}/test-runs`, MCP `test_task`, CLI `scantor dev run --remote`,
   automatic in the editor via `SCANTOR_DEV_MODE=remote`; outside the editor the CLI first syncs the
   folder with `uploadTask?publish=false`): creates a `testRuns` doc and a `testRun` job. The job streams the
   helper `snapshot` into `scantor task build - --tag tasks/<taskId>:draft-<packSha256> --skip-check
   --reuse-existing --expect-name <task> [--allow-privileged]` without push (`--allow-privileged` is
   passed iff the task's space may run privileged revisions, as for revision builds: the user's `canRunPrivileged`
   for a personal space, the group's for a group space; the test-run container itself is
   never privileged): static checks and describe always run, the image
   build is skipped when the content-addressed draft image already exists (`draftImage.cached`), and the
   type check is skipped. The job validates the inputs with ajv against the described schemas (failures:
   BuildErrors with phase `config`; referenced uploads must be uploads of the task's space), then runs one container `scantor-t-<testRunId>` on `scantor-egress`
   with `scantor runtime local --spec /scantor/in/spec.json` ([runtime](runtime.md) §15): the manifest's
   per-process resources, `processes=1` and a total timeout (`SCANTOR_TEST_RUN_TIMEOUT`). Results, structured
   errors (a scheduling failure is a BuildError with phase `schedule`), logs and files are stored
   (`testRunAnalyses`, S3 `test-runs/<id>/…`, files fetched with `CopyFromContainer` from `/scantor/out`)
   and streamed over SSE (`GET /api/test-runs/{id}/stream`). `wait` on the POST/GET returns when the test
   run settles. Draft images are never pushed and are removed after `SCANTOR_DRAFT_IMAGE_RETENTION`.
6. **Publish** (`POST /api/tasks/{task}/revisions`, MCP `publish_revision`, and `uploadTask` unless
   `publish=false`): the request takes the snapshot **synchronously** ([tasks](tasks.md) §10). Helper
   `snapshot` streams the pack into S3 under a temporary key `tmp/snapshots/<uuid>.tar.gz` while the
   orchestrator hashes the uncompressed stream and checks it against the helper's `summary.packSha256`.
   When a `queued`, `building` or `ready` revision of the task has that hash, the temporary object is
   deleted and that revision is returned (de-duplication). Otherwise the object is copied to
   `snapshots/<taskId>/<packSha256>.tar.gz` (skipped when that key already exists) and the temporary
   object is deleted; leftovers of a crash expire through the `tmp/` lifecycle rule
   ([data model](data-model.md) §9). Only then is the next revision number allocated atomically
   (`tasks.revisionSeq`) and the revision inserted `queued` with `source.{kind, packSha256, packBytes,
   fileCount}`, `snapshotKey` and its `revisionBuild` job. The job (concurrency
   `SCANTOR_BUILD_CONCURRENCY`, FIFO, shared with test-run builds) streams the **stored S3 snapshot**,
   never the live workspace, into `scantor task build - --tag
   localhost:${SCANTOR_REGISTRY_PORT}/tasks/<taskId>:<revisionId> --push --push-gate 3 --expect-name
   <task> [--allow-privileged] --events ndjson` ([tasks](tasks.md) §9), so edits after the publish never
   reach the revision and a job restarted from scratch after a lease expiry rebuilds exactly the recorded
   content:
   - `pack`/`static`: manifest schema, `manifest.name == task.name`, required files, Dockerfile
     policy (BuildKit parser), forbidden labels; privileged manifests require the `canRunPrivileged` of the
     task's space (`--allow-privileged`), never the publisher's own flag.
   - `build`: BuildKit via the Engine API on the host daemon, build arg `SCANTOR_BASE` pinned by digest,
     timeout `SCANTOR_BUILD_TIMEOUT`, size check `SCANTOR_MAX_IMAGE_BYTES`, post-build label check; no
     registry credentials are passed into builds.
   - `describe`: container `scantor-b-*` (worker hardening, `--network none`, `SCANTOR_DESCRIBE_TIMEOUT`)
     running `scantor runtime describe` → JSON Schemas of the four types (configs in input mode, Result in
     output mode), defaults, schedule (`{kind: "template", template}` or `{kind: "custom"}`), protocol
     version, secret/upload/file paths.
   - `check`: `scantor runtime check` (`SCANTOR_CHECK_CMD`: basedpyright, tsc, go vet).
   - `push`: after the gate handshake with registry GC on fd 3 (`cursor.phase` `push`/`waitRegistry`,
     [tasks](tasks.md) §9.7, [deployment](deployment.md) §14.1),
     `localhost:${SCANTOR_REGISTRY_PORT}/tasks/<taskId>:<revisionId>` with the orchestrator registry
     credential (`SCANTOR_REGISTRY_PUSH_PASSWORD`, §10); the digest and platform (os/arch) are recorded.
   NDJSON events become the build log (`build-logs/<revisionId>.ndjson`); errors become
   `revision.errors[] = {phase, file?, line?, column?, message}`. The revision ends `ready` or `failed`.
   Build cache is pruned to `SCANTOR_BUILD_CACHE_MAX_BYTES`.

### 11.2 Scan execution

```
POST /api/scans ─► scans{creating} ─► reconciler: exchanges✓ queue scantor.scan.<id> user scan-<id> perms ─► running
   ─► placement: workers{pending→assigned} ─► nodes.assignmentsRev++ ─► node long-poll returns
   ─► node: pull base + task image by digest, create scantor-w-<id>, inject runtime, start
   ─► runtime: GET /api/runtime/bootstrap ─► AMQP (scan user) ─► connector processes (hello)
   scheduler: resolve ─► schedule stream ─► publish (confirms, nack = backpressure) ─► checkpoint ─► done
   runners:  consume (1 channel/process, prefetch 1) ─► run ─► upload files ─► publish result ─► ack
             └─ retryable error ─► attempt event + delayed republish (x-opt-delivery-time) ─► ack
   ingestor: scantor.results.ingest ─► guarded upserts analyses ─► hint counters ─► recount ─► completion
```

1. **Start** (`POST /api/scans {revision: "echo@latest", taskConfig, scanConfig, settings, group?}`): resolve the
   revision reference (`echo@3` or `team-a/echo@3`; its task must be in the caller's personal space or in a group the
   caller is a member of, admins any group, and the revision `ready`); choose the scan's space (`group` omitted: the
   task's space; null: the caller's personal space; a group); reject privileged revisions when that space may not
   run them (403); reject while a RabbitMQ alarm is active (503 `brokerAlarm`); validate
   task and scan config with ajv (`useDefaults`) against the revision schemas and store the effective
   configs (`writeOnly` values encrypted and masked); merge settings over the manifest defaults and
   validate limits; verify referenced uploads (`"x-scantor": "upload"` fields; uploads of the scan's space only); for template schedules run
   `scantor templates estimate <name> --config - [--upload <id>=<lines>]…`, whose semantic template
   validation failures (exit 2) become 422 `configInvalid`, and require `confirm=true` above
   `SCANTOR_SCAN_CONFIRM_THRESHOLD`; reject above `SCANTOR_MAX_ANALYSES_PER_SCAN` ([api](api.md) §5.1).
   Insert the scan with `state=creating`, `round=1`, `scheduling.state=pending`, `scheduling.epoch=0`, the chosen
   space and the caller as creator (a group that started being deleted meanwhile removes it again, 404).
2. **Topology** (reconciler, level-triggered): ensure exchanges `scantor.analyses`, `scantor.results`,
   `scantor.dead`; declare quorum queue `scantor.scan.<scanId>` (`x-delivery-limit`
   `SCANTOR_DELIVERY_LIMIT`, DLX `scantor.dead`, at-least-once dead-lettering, `x-overflow=reject-publish`,
   `x-max-length` `SCANTOR_SCAN_QUEUE_MAX_READY`, `x-consumer-timeout = timeoutMs + SCANTOR_UPLOAD_TIMEOUT
   + 5m`), bind it with routing key `<scanId>`; create RabbitMQ user `scan-<scanId>` with the HMAC
   password, vhost permissions, topic permissions on both exchanges, and user limits; then set
   `state=running`, `startedAt`.
3. **Placement** (reconciler): desired workers = 1 scheduler while `scheduling.state ∈ {pending, running}`
   plus `settings.workers` runners. Hard filters: node online and not cordoned, architecture equals
   `revision.platform.arch`, pool/labels match `settings.nodeSelector`, DinD mode for privileged
   revisions, node worker capacity, reserved CPU/memory (per process × processes), free disk ≥
   `SCANTOR_NODE_MIN_FREE_DISK`, the `maxWorkers` of the scan's space (the user's for a personal space, the
   group's for a group space; a missing user or group places nothing). Score: least allocated ratio, ties by node id;
   the scheduler prefers the built-in node; healthy workers never move. Unplaceable workers stay
   `pending` with a reason (scan condition `workersPending`). A placed worker becomes `assigned` and the
   node's `assignmentsRev` increments. New images respect `SCANTOR_PLACEMENT_MAX_CONCURRENT_PULLS`. An admin's node
   allocations keep at least that many of a scan's runners on chosen nodes (allocated runners wait for their node
   with `nodeAllocation`, never elsewhere) and scan node limits cap its runners per node (`scanNodeLimit`); the other
   runners float as above. A lowered limit drains the runners above it, and an allocation that grows or moves drains
   the floating runners beyond `settings.workers` minus the allocations, like a scale-in; lowering an allocation alone
   drains nothing (D32, [nodes](nodes.md) §12.9).
4. **Node** (`GET /api/node/assignments?rev=<n>&wait=25` returns early on a newer rev): pull the base image
   (public registry) then the task image by digest (registry token flow with the node token), one pull at a
   time; create `scantor-w-<workerId>` idempotently (name conflict = adopt) with entrypoint
   `/scantor/scantor runtime worker`, `CopyToContainer` of the daemon's binary, CapDrop ALL + allowlist,
   `no-new-privileges`, `PidsLimit`, `Init`, log rotation, no tmpfs on `/tmp` (the runtime's work root
   `/tmp/scantor` lives on the container's disk-backed writable layer), memory = processes × memoryMiB +
   256 MiB, CPU = processes × cpus, env `SCANTOR_URL` (profile) and `SCANTOR_WORKER_TOKEN` (plus
   `SCANTOR_DIND=1` for privileged/sysbox DinD workers); start; report
   every 10 s through `POST /api/node/status` (a complete snapshot: worker states, applied limits, crash
   exit codes, OOM, 4 KiB log tails). Crashed containers restart in place with backoff; an exit with a
   non-zero code or an OOM kill raises the scan condition `crashLoop`, while exit 0 (the runtime stopping
   after drain, stop or 401) never does ([nodes](nodes.md) §6.5).
5. **Runtime bootstrap**: `GET /api/runtime/bootstrap` returns scan id, role, epoch, effective configs
   with secrets (runners get only the task config), settings, the revision's normalised `entry`, AMQP URL,
   per-scan credentials and the queue's consumer timeout for the node's profile, limits (including
   `maxProcessesPerWorker` and `minFreeTmpBytes`), intervals, and for the scheduler the restart count
   (`scheduler.restarts`; the `schedule` ctx `attempt` starts at `restarts + 1`), the checkpoint, resolved templates, upload
   URLs and data-source URLs. With `SCANTOR_DIND=1` the runtime first starts
   `dockerd` (the task image must contain it; otherwise the worker fails with a clear error) and waits up to
   60 s for `/var/run/docker.sock` ([runtime](runtime.md)). The runtime spawns connector processes from
   `SCANTOR_CONNECTOR_CMD` with `{entry}` substituted (worker token removed from their env,
   `oom_score_adj=1000`, own process group), completes the `hello` → `welcome` → `ready` handshake with each
   ([protocol](protocol.md) §4), checks free space under `/tmp/scantor` (reported as `tmpFreeBytes`), then
   starts consuming. It polls `POST /api/runtime/state` every 5 s ± 20 % (reports `busy[]`,
   receives `action` and `processes`, corrects its clock offset from `serverTime`). If the orchestrator is
   unreachable it keeps its last known state and keeps working; only an explicit `stop`, a 401, or the
   deletion of its RabbitMQ user stops it.
6. **Scheduler**: for template schedules, first resolve non-deterministic inputs (`latest` → concrete
   list id/month) and record them with `POST /api/runtime/scheduler/resolved` (resume always uses the
   stored resolution). On resume from checkpoint `{confirmed: N, tailHash}`, regenerate and discard items
   0..N−2 and verify the hash of item N−1 (mismatch → scheduling fails with "schedule() is not
   deterministic"). Stream items (natively for unwrapped templates, otherwise from the connector), enforce
   `SCANTOR_MAX_ANALYSIS_CONFIG_BYTES` and `SCANTOR_MAX_ANALYSES_PER_SCAN`, publish
   `{v:1, analysisId, scanId, seq, round, attempt:1, config, scheduledAt}` with confirms and `mandatory`;
   a nack means the queue is full: wait 2 s ± jitter and republish only nacked seqs. Checkpoint the
   contiguous confirmed prefix every ≤ 5 s or 1000 items (`POST /api/runtime/scheduler/checkpoint`), then
   report `POST /api/runtime/scheduler/done`. Stale epochs get 409 and the scheduler exits.
7. **Runners**: one AMQP channel + consumer with prefetch 1 per process, plus one shared confirm-mode
   publisher channel. For a `redelivered` message the runtime first asks
   `POST /api/runtime/analyses/status` and acks immediately if the analysis is already final for that
   round. Otherwise it runs the analysis with the per-analysis timeout (process group killed on timeout).
   - success: upload the files registered during the run (one `POST /api/runtime/uploads/presign` for
     all of them, then a PUT per file, §11.5), publish the result (confirm, `mandatory`,
     `user_id=scan-<scanId>`), then ack. Failed attempts upload nothing.
   - retryable error with attempts left: publish an `attempt` event, republish the analysis with
     `attempt+1` and `x-opt-delivery-time` = clock-corrected now + backoff (≥ server now + 1 s), then ack.
   - non-retryable error or attempts exhausted: publish a failed result, then ack.
   - container death: the broker redelivers (delivery count +1); after `SCANTOR_DELIVERY_LIMIT` the message
     dead-letters to `scantor.dead` → `scantor.dead.ingest` → recorded as failed (`crash`).
   The runtime never uses `basic.reject`; it nacks with requeue only to give work back (drain, unhealthy).
   Processes are recycled after `maxAnalysesPerProcess` analyses and after any timeout or crash.
8. **Ingestor**: scan identity comes only from the AMQP `user_id`; `_id = <scanId>-<seq>`; documents are
   built field by field. One unordered `bulkWrite` (w: majority) per batch of guarded upserts with
   `round`; E11000 on an upsert means "duplicate, already better" → ack. Results of unknown, `deleting` or
   `deleted` scans are acked and dropped. Live counters (`$inc` hints), a 5-minute completion rate window
   and the circuit breaker (`SCANTOR_BREAKER_MIN_ATTEMPTS`, `SCANTOR_BREAKER_RATIO`,
   `SCANTOR_BREAKER_WINDOW`) are updated per flush.
9. **Recount and completion**: triggered when the hint shows terminal ≥ confirmed, on scheduler `done`,
   at the end of retry-failed, on resume, and every 60 s per running scan (paused scans: recount only, while
   their hints changed since the last recount). The recount aggregation writes
   exact `stats`; completion is one conditional `findOneAndUpdate` requiring `state=running`,
   `scheduling.state ∈ {done, failed}`, the current `round`, and terminal ≥ confirmed. It sets
   `completed`, or `failed` when `scheduling.error` is set. The reconciler then removes workers, the
   RabbitMQ user and the queue. Terminal scans are recounted once more two minutes after entering their
   terminal state, to absorb late duplicates still in the ingest queue.
10. **Stall detection** (reconciler, [queue](queue.md) §9): a running scan with scheduling finished,
    ready + unacked + delayed = 0 (management API), no busy process, and a recount below confirmed, all
    continuously for `SCANTOR_SCAN_STALL_AFTER`, gets its missing seqs inserted as `lost` (no config), its
    remaining `pending`/`retrying` documents converted to `lost` (they keep their config), a `stalled`
    condition, and completes. A late result still replaces `lost`, and retry-failed re-runs every `lost`
    document that kept its config (§11.3).

### 11.3 Lifecycle operations

All lifecycle routes only change intent in MongoDB (plus a job where noted); the reconciler converges.

| Operation | Allowed from | Immediate effect (API) | Convergence |
|---|---|---|---|
| **pause** (`pauseScan`) | `running` | `state=paused`, `stateReason={code:"user"}`, `pausedAt` | All workers → `draining`; daemons stop them with `SCANTOR_WORKER_DRAIN_GRACE` (+5 s); runtimes cancel consumers, finish in-flight work within the grace, nack the rest (uncounted). Queue (ready + delayed) and RabbitMQ user stay. Late results are ingested; completion cannot happen while paused. |
| auto-pause | `running` | ingestor sets `state=paused`, `stateReason={code:"failureRate"}`, condition `breakerTripped` | as pause |
| **resume** (`resumeScan`) | `paused` | `state=running` | Placement creates new workers; a new scheduler (if scheduling is unfinished) gets `epoch+1` and resumes from the checkpoint; completion check runs. |
| **scale** (`scaleScan {workers?, processes?}`) | `creating`, `running`, `paused` | `settings.workers` / `settings.processes` | workers: runners added, or the least-busy runners (from in-memory `busy[]`) drained. processes up: assignment raises limits (`ContainerUpdate`) → node reports applied → state poll returns the new `processes`. processes down: state poll returns the lower value at once → runtime drains slots → reports → assignment lowers limits. |
| **cancel** (`cancelScan`) | `creating`, `running`, `paused` | `state=cancelled`, `completedAt` | Reconciler in this order: delete RabbitMQ user `scan-<id>` (force-closes every worker connection), delete the queue (drops ready, delayed, unacked), remove workers, set `pending`/`retrying` analyses to `cancelled`, recount (never-run seqs count as cancelled implicitly). Results already in the ingest queue are still recorded. |
| **retry-failed** (`retryFailedAnalyses`) | `running`, `completed`, `failed`, `cancelled`, with `scheduling.state ∈ {done, failed}` and no active retry job | `round=R+1`, `scheduling.state=retrying`, `state=running` (if terminal), `completedAt=null`, job `scanRetryFailed` | Topology re-ensured. The job (cursor by seq): for a previously cancelled scan, first materialise never-run seqs as `cancelled` docs; then set every `failed` or `lost` doc with a stored config to `{status: pending, round: R+1, attempt: 0}` (`cancelled` docs and gap-filled `lost` docs without a config are never retried; restart the scan instead); then publish those configs with `round: R+1, attempt: 1` using the scheduler's nack-and-wait loop; finally `scheduling.state` returns to `failed` if `scheduling.error` is set, else `done`, and completion is checked. |
| **restart** (`restartScan`) | any except `deleting`, `deleted` | creates a **new** scan (clone) in the original's space with the acting user as creator: same revision, same effective configs (including secrets), same settings with optional `workers`/`processes`/`name` overrides, `clonedFrom` | Normal start flow; templates resolve again. The original is untouched. 409 `revisionUnavailable` if the revision was deleted; 404 when the actor can no longer access the revision's task or a referenced upload left the scan's space. |
| **delete** (`deleteScan`) | `completed`, `failed`, `cancelled` | `state=deleting`, job `scanDelete` | Job: cancel the active script runs that read the scan (§11.7), then stop the writes of the scan's exports (queued and running ones become `failed` with `scanUnavailable`, their jobs are cancelled, phase `exportJobs`), then ensure the RabbitMQ user, then the queue, absent; delete workers docs, analyses in 10 000-doc batches by seq (after 10 s of batches the job gives its slot to due deletions and continues after them; two run at once), S3 prefix `files/<scanId>/`, the scan's exports and events; after a settle delay of 2 × `SCANTOR_INGEST_FLUSH_INTERVAL` + 10 s (the job defers itself for it and holds no slot meanwhile), a final `analyses.deleteMany({scanId})` sweep removes any result the ingestor wrote in the instant before its scan-state cache saw `deleting` ([queue](queue.md) §6.3); then the uploads a user purge kept for the scan (in the personal space of a user who is gone or being deleted) are deleted once no other live scan references them, and `state=deleted`, `purgeAfter = now + SCANTOR_TOMBSTONE_DAYS`. The ingestor drops results for the scan from then on; MongoDB TTL purges the tombstone. |
| **move** (`moveScan {group}`) | any except `deleting`, `deleted`, and not while an unfinished script run reads the scan | conditional update of `spaceId`/`groupId` to a space the mover may create in (a group of the mover, or the mover's personal space); the script runs are counted again after it and a run inserted meanwhile rolls the move back (409); then the same update on its workers, exports, the jobs of the scan and its exports, and its events; event `scan.moved` in the new space | Nothing else changes: analyses, files, the queue and the RabbitMQ user stay, and the creator stays. Placement counts the scan's workers against the new space's cap from the next pass (§11.10). An active privileged scan cannot move into a space that may not run it (403 `privilegedNotAllowed`). |

### 11.4 Node join and offline handling

1. Admin creates the node (`POST /api/nodes {name, pool?, labels?, maxWorkers?}`); the response shows the
   token once with a `docker run` command and a compose snippet. The node is `pending`.
2. Operator runs `docker run -d --name scantor-node --restart unless-stopped -v
   /var/run/docker.sock:/var/run/docker.sock -e SCANTOR_URL=<public url> -e SCANTOR_NODE_TOKEN=snt_…
   ghcr.io/lonetis/scantor:<version> node`.
3. The daemon refuses plaintext to non-private hosts (unless `SCANTOR_ALLOW_INSECURE_TRANSPORT=true`),
   computes an `instanceId` (Docker engine ID + boot nonce), and calls `POST /api/node/hello`. The
   orchestrator checks the token, the version compatibility window and the instance lease (a live lease of
   a different Docker engine → 409 `nodeInstanceConflict`; a restarted daemon on the same engine takes
   over at once), stores reported info (arch, CPUs, memory, disk, effective DinD mode, capacity, the node
   resolver's state) and the daemon configuration, clears the daemon overrides of a previous instance (event
   `node.daemonOverridesCleared`), sets `online`, and returns the node id, profile, intervals,
   `minFreeDiskBytes` and the endpoint hosts (§8).
4. The daemon applies the egress deny list, ensures `scantor-workers` (bridge, `enable_icc=false`), starts
   its node resolver manager as the first loop after the network check (never waiting for it: workers that
   need a container in the first seconds wait at most a short settle window, then use Docker's DNS;
   [nodes](nodes.md) §6.11), rebuilds its state from containers labelled `scantor.managed=true` +
   `scantor.node=<nodeId>` named `scantor-w-<workerId>` (adopt assigned, remove unassigned after the first
   assignments response), then loops: assignments long-poll (the desired set and the daemon overrides, applied
   before the desired set, [nodes](nodes.md) §6.12), reconcile, status every 10 s (a complete snapshot of its
   workers, the node resolver's state, the daemon configuration and the node metrics, which its metrics loop
   measures apart with the metrics helper, [nodes](nodes.md) §6.13), image GC after
   `SCANTOR_NODE_IMAGE_RETENTION` (immediately when free disk drops below `minFreeDiskBytes`).
5. **Offline**: no status for `SCANTOR_NODE_OFFLINE_AFTER` → node `offline`, its non-terminal workers
   `lost` (their tokens stop validating immediately), events and conditions raised, replacements placed
   elsewhere (new worker ids; a new scheduler gets `epoch+1`). Messages held by lost workers return to the
   queue when their AMQP connections die; duplicate executions are deduplicated by the ingestor. Silence
   counts only while the orchestrator could receive statuses: after its start, a lock failover, a paused
   process or a MongoDB outage the detection waits for a grace first ([nodes](nodes.md) §7.4).
6. **Return**: the next hello/status sets `online`; the desired set no longer contains the lost workers,
   so the daemon drains and removes their containers.
7. **Rotate / revoke** (`POST|DELETE /api/nodes/{id}/token`): rotation replaces the hash (the old daemon
   gets 401 and the node eventually goes offline until it is restarted with the new token); revocation
   sets `revoked`, marks its workers `lost` immediately and denies registry pulls. Deleting a node revokes
   it and removes the record. The built-in node (record name `builtin`) cannot be deleted, rotated or
   revoked; its token is derived from `SCANTOR_SECRET` by the daemon itself (`SCANTOR_NODE_BUILTIN=true`),
   and the orchestrator stores the matching `tokenHash` at every boot.

### 11.5 Files upload and download

1. Inside `run`, the connector calls `ctx.files.put(name, data|path, contentType?)`: it writes the data
   (or copies the given file) into the execution's `ctx.filesDir` and sends a `file` message
   ([protocol](protocol.md) §5.6). The runtime opens the path with `O_NOFOLLOW` (a regular file inside
   `filesDir`), checks the name (1–255 characters, no NUL, `/` or `\`, unique within the execution),
   `SCANTOR_MAX_FILE_BYTES` and `SCANTOR_MAX_FILES_PER_ANALYSIS`,
   computes size and SHA-256, **generates the `fileId` (uuid v4)** and answers at once with the final
   FileRef `{id, name, size, sha256, contentType}`, which user code may embed in the result
   ([runtime](runtime.md) §8.4).
2. Only after a **successful** outcome, the runtime calls `POST /api/runtime/uploads/presign {seq, round,
   attempt, executionId, files: [{fileId, name, size, sha256, contentType}]}` once for all registered files.
   The orchestrator takes the scan id from the worker token, validates the runtime-generated `fileId`s
   (uuid v4, unique within the call), checks the limits and the storage quota of the scan's space
   (`SCANTOR_USER_STORAGE_QUOTA_BYTES`, measured per personal space and per group space), generates the keys
   `files/<scanId>/<seq>/<executionId>/<fileId>/<safeName>` itself, and presigns PUTs (expiry
   `SCANTOR_UPLOAD_TIMEOUT`) for the node's S3 endpoint with `Content-Type` and `Content-Length` signed.
3. The runtime PUTs the bytes directly to RustFS (at most 4 in parallel, retried within the delivery's
   holding budget, [runtime](runtime.md) §8.10). Upload time does not count toward the analysis timeout;
   files of failed attempts are never uploaded. The result message lists every file registered during the
   execution (FileRefs without keys); the ingestor recomputes the keys with the same function as the
   presign route and stores them on the analysis. Files of losing duplicate executions remain under their
   own `executionId` prefix until the scan is deleted.
4. Download: `GET /api/analyses/{analysisId}/files/{fileId}` checks access through the scan's space and returns
   a presigned GET for `SCANTOR_S3_PUBLIC_URL` (10 minutes, created per request) with
   `Content-Disposition: attachment; filename*=UTF-8''…` and `Content-Type: application/octet-stream`,
   except png/jpeg/gif/webp which are served inline with the forced image type. `?redirect=true` answers
   302. Browsers download straight from RustFS; bucket CORS allows only the dashboard origin. Clients that
   cannot reach `SCANTOR_S3_PUBLIC_URL`, MCP agents above all, read the content inline instead:
   `GET …/files/{fileId}/content?offset&length` (`readAnalysisFile`, `readTestRunFile`) reads one byte range
   (at most 96 KiB) of the stored FileRef's key with an S3 `Range` GET on the internal endpoint and returns it
   as JSON, UTF-8 text or base64 ([api](api.md) §4.15).
5. Test-run files: local mode writes them to `/scantor/out/files/<seq>/<fileId>/<safeName>`; the `testRun`
   job fetches `/scantor/out` with `CopyFromContainer` and uploads them to
   `test-runs/<testRunId>/files/<seq>/<fileId>/<safeName>`.
6. Parquet exports list the files of their analyses instead of copying them: a download tool fetches each listed file
   through the export link at `files/<seq>/<fileId>/<safeName>` (the layout of test runs and bundle runs), and `/dl`
   redirects it to a presigned GET of the stored key, built from the file seal without reading the analysis (§11.12).

### 11.6 Push notifications

```
event writer (writeEvent, writeEvents, recordEvents)
  → events.insert            (the timeline, data model §4.11)
  → publishEvents            (server/utils/event-sinks.ts; returns at once)
      notifications sink: accept = triggerOf(event) ≠ null and SCANTOR_NTFY_URL set   (no I/O)
      consume: recipients = the users of the subject's current space (read fresh): the user of a personal space,
               every current member of a live group; the subscribed admins for owner-less node events
               per recipient with an enabled channel subscribed to the trigger (30 s cache):
               createJob {kind: notification, userId: recipient, spaceId: recipient, subject: {notification, <uuid>},
                          params: {trigger, event}}
jobs runner (reconciler, 4 at once)
  → read the recipient's settings fresh: disabled, unsubscribed, no longer admin, feature off → succeed (skipped)
  → re-check the recipient's access to the subject's current space (admin power does not count) → else skipped
  → build the message (scan name and counts read within that space; a group subject's title starts with "<group>: ")
  → POST <SCANTOR_NTFY_URL>/ {topic, title, message, priority, tags, click}   (Bearer token, no redirects, 10 s)
  → record lastDelivery; 408/429/5xx/unreachable → retry with backoff; other answers → failed
```

1. Writing an event never waits for notifications and never fails because of them: the sink runs detached,
   and its failures are logged. Events written by a direct insert (the ingestor's security events) notify
   nobody.
2. A job per recipient keeps deliveries independent: one user's broken token never delays another's, and a
   restart resumes the queued jobs. A delivery that the user disabled in the meantime is skipped, and so is one
   whose recipient left the group or lost the subject to a move before it was sent. Each member of a group
   receives the group's events under that member's own trigger settings.
3. The ntfy server is the operator's configuration only. Users choose a topic and an optional access token
   on their account page; the orchestrator therefore never sends a request to an address a user chose
   ([security](security.md) NTF-1).

### 11.7 Script runs

```
startScriptRun {scans, config, secrets, settings}           (UI run form, MCP start_script_run, CLI scripts run)
  → checks: script, scans of the script's space, config size, settings caps → helper snapshot --script → S3 tmp
  → config schema (describe of this pack), MCP confirmation → script-runs/<id>/source.tar.gz
  → scriptRuns.insert (queued, script's space, creator = starter, secrets sealed) + job scriptRun → 201
jobs runner (api, SCANTOR_SCRIPT_RUN_CONCURRENCY per process, …_PER_USER per space)
  → building: scantor script build - < source.tar.gz → image scripts/<scriptId>:<packSha256> (local)
  → create scantor-s-<id> (scantor-scripts, hardened, runtime injected, SCANTOR_URL + ssr_ token)
  → running (conditional update, then start) → follow the log into scriptRunLogs, wait, enforce the timeout
container: runtime script → python -m scantor.script main.py
  → /api/script-runtime/bootstrap, describe, scans/{id}/analyses (NDJSON), progress, checkpoint, outputs, finish
exit → completed (0) │ failed (reported error, crash, OOM, timeout) → event, container removed
```

1. The run snapshots the folder at start, like a revision publish (§11.1 step 6), so later edits never change it;
   restarts build the script's current folder ([scripts](scripts.md) §5).
2. The image is built by the task pipeline's code without describe, check or push, under the shared build slots;
   unchanged code reuses its content-addressed image.
3. The container's only credential is its run's token, valid while the run is `running`, and the script runtime
   API accepts it only from a peer in `scantor-scripts`; every route re-checks that each scan is one of the run's
   and still in the run's space, and the token holds only while that space may run code (a personal space whose
   user exists and is not banned, a group that is not being deleted). Analyses stream in seq windows with checkpoint
   lines, files and outputs move as presigned internal S3 requests, never through the orchestrator.
4. An orchestrator stop detaches: the container keeps running, the job is requeued with its attempt refunded,
   and the next claim adopts the container by its recorded id and resumes the log from a Docker timestamp cursor.
5. Cancelling (by the user, a scan or script deletion, a lockout or a purge) stops the container with a 60 s
   grace; the reconciler's `scripts-gc` fails runs without a job, removes orphan containers and old images, and
   deletes runs after `SCANTOR_SCRIPT_RUN_RETENTION_DAYS` ([scripts](scripts.md) §6).
6. A run lives in its script's space: members of a group run each other's group scripts on the group's scans, and
   the outputs count against the space's storage quota. A restart re-seals the original's secrets only for the user
   who started the original; anyone else passes them again, so one member's secrets never reach code another member
   started ([scripts](scripts.md) §5).

### 11.8 Bundles

```
createRevisionBundle (revision page "Bundle", CLI revisions bundle)          (owner, x-mcp false)
  → resolveTask + resolveTaskRevision; ready and not privileged (409 revisionNotReady / bundleUnsupported)
  → an active, or ready + unexpired + same scantorVersion bundle is returned (200)
  → otherwise: old job cancelled, object and document deleted → bundles.insert (queued) + job bundle → 201
jobs runner (api, SCANTOR_BUILD_CONCURRENCY build slots shared with builds, 1 per space)
  → running: scantor task bundle - --image <revision tag> --pull localhost:<port>/tasks/<taskId>@<digest>
             --output-fd 3 --events ndjson                (stdin: bundle info, env: + push password)
       → inspect --image, else pull --pull → check linux/<arch> of image, info and daemon
       → tag scantor-bundle/<uuid>:src → BuildKit: FROM src + /scantor/{scantor,bundle.json}, ENTRYPOINT
         runtime bundle → tag scantor-bundle/<uuid>:build → size and label checks
       → docker save → names rewritten to localhost/scantor/<task>:<n> → gzip → fd 3 → temporary tags removed
  → fd 3 → SHA-256 + byte count → S3 bundles/<taskId>/<bundleId>.tar.gz (multipart)
  → ready (bytes and sha256 equal the step's result) │ failed (content error, or the last attempt): object deleted
getRevisionBundle → Bundle with a presigned 10-minute application/gzip download and the recipient's commands
recipient: docker load -i <file> → docker run --rm -v "$PWD:/work" localhost/scantor/<task>:<n> [flags]
  → runtime bundle (PID 1 reaper) → bundle.json → flags, uploads, effective configs, settings → local mode
    streaming → results/<stamp>/{results.jsonl, files/, run.json} under /work
```

1. The bundle info is built in the orchestrator as an allowlist from the revision (describe output, settings
   defaults without `workers`, `nodeSelector` and `privileged`, the test-run limits plus
   `SCANTOR_MAX_PROCESSES_PER_WORKER`) and parsed again strictly by the Go step, which writes only its own
   re-marshalled form into the image. It holds no secrets, credentials, master URLs, ids or operator data-source
   overrides ([security](security.md) §6.21).
2. The image is derived with BuildKit from the revision image the scans run, so the bundle holds exactly those
   layers plus one; the master never tags the public name, so the `echo:3` bundles of two spaces cannot collide. The
   image and file names never carry the group (`team-a/echo@3` gives `localhost/scantor/echo:3`). The
   step pulls the revision by digest when the built-in node's image GC removed the local tag.
3. A bundle is single-architecture: the baked runtime is the daemon's native binary, so the revision image, the
   bundle info and the daemon must share one `linux/<arch>`.
4. One bundle per revision: a failed, expired or outdated (`scantorVersion`) bundle, or `rebuild=true`, replaces
   it. Bundles expire after `SCANTOR_BUNDLE_RETENTION_DAYS` (TTL index and the `bundles/` lifecycle rule); task
   deletion and user purge remove them with their objects; the tasks GC removes leftover temporary tags.
5. The recipient needs only Docker. Bundle mode validates and fills the configs with the baked schema defaults,
   turns files named at upload fields into local uploads, and runs the schedule and the analyses in one container
   on local mode's streaming run path, without any API client ([runtime](runtime.md) §15.6–§15.9).

### 11.9 Tunnel requests

```
client ──https──► Cloudflare edge (TLS ends; appends the client address to X-Forwarded-For)
  ──► cloudflared (profile cloudflare-tunnel; outbound connection, no published port)
  ──http, Host = tunnel host──► orchestrator:3000                   (never through Traefik)
request hook   security headers of the tunnel origin: HSTS, frame-src 'none', no S3 origin
00.request     client IP = rightmost X-Forwarded-For (cloudflared is a trusted proxy)
               peer is cloudflared and Host is the tunnel host → tunnel
               exactly one of the two → 421 │ neither → public
01.tunnel      /api/node, /api/runtime, /api/script-runtime, /api/tools, /api/registry,
               /api/editor, /dl → 404 notFound
10.auth        cookie session on the tunnel instance of better-auth; CSRF against the tunnel origin
/api/auth/*, /.well-known/*, /mcp
               the tunnel instance: issuer <tunnel URL>/api/auth, resource <tunnel URL>/mcp
```

1. A request is a tunnel request only when both marks hold: the socket peer resolves to the compose service
   `cloudflared` (only addresses on a network the orchestrator is attached to count, and never those in
   `scantor-sandbox` and `scantor-scripts`) and `Host` is the tunnel host. One mark alone is a routing mistake or a forgery and gets 421, before any route runs. Without
   `SCANTOR_TUNNEL_URL` no request is a tunnel request; while `SCANTOR_DISCLAIMER_URL` is set without it, every request
   on the dashboard listener from `cloudflared` or from any other peer in a `scantor-tunnel` subnet gets 421 (the
   tunnel then serves only the disclaimer page, whose route targets `orchestrator:3002`, §11.11), and a request whose
   `Host` is the disclaimer host name gets 421 from any peer. The loopback listener of the MCP bridge is always public;
   `nuxt dev` has no socket peer and decides by `Host` alone ([auth](auth.md) §4.5).
2. Through the tunnel, users reach the dashboard, the REST API with user principals, `/api/auth/*`, the discovery
   documents and `/mcp`; admins keep their admin power there. The machine APIs, the registry token, the editor
   handoff and the admin-tools routes answer 404 before any body or credential is read: nodes, workers and
   script runs never come through the tunnel, and the editor and the admin GUIs live on hosts it does not serve.
   Presigned S3 URLs point at `SCANTOR_S3_PUBLIC_URL`, so the UI disables the editor, the admin tools and
   downloads there (`getInstanceInfo.origin`, `features`); uploads through `/api/uploads` and inline file reads
   work. Export links (`/dl`) answer 404 there too, while `getExportLinks` works and returns links on the public URL
   (§11.12).
3. Every origin has its own better-auth instance (shared collections, keys and secret): its own `baseURL`, trusted
   origin, host-only cookies, passkey rpID, OAuth issuer and MCP resource. A tunnel sign-in is a separate session,
   and an access token issued on one origin is refused on the other origin's `/mcp` ([auth](auth.md) §2.2).
4. Cloudflare answers 524 when the origin sends no response within its Proxy Read Timeout (125 s) and caps request
   bodies by plan, so `wait` through the tunnel, which sends nothing until it ends, is clamped to 90 s ([api](api.md)
   §1.9) and large uploads may need the public URL ([deployment](deployment.md) §10.2).

### 11.10 Spaces, groups and moves

```
admin    createGroup {name, description?, memberIds?, canRunPrivileged?, maxWorkers?} → groups.insert
         addGroupMember │ removeGroupMember ─removal─► membership hooks (editor: stop when it mounts the group)
request  10.auth: groupIds = groups.find({memberIds: user, deletingAt: null})   (fresh, never cached; failure → 503)
         spacesOf = [user id, …groupIds]
create   {…, group?} → resolveTargetSpace → insert {spaceId, groupId, userId: caller}
         → group still live? else remove the document, 404
read     accessFilter (lists) │ loadOwned (by id) │ resolveTask, resolveScript (id, name, <group>/<name>); else 404
move     {group | null} → resolveTargetSpace → conditional update of spaceId/groupId
         (tasks, scripts: + moving marker → helper move of the folder) → cascade → <kind>.moved
delete   deleteGroup → 409 groupInUse while the space holds resources │ deletingAt + job groupDelete:
         check → editors (hooks, deleted) → workspace (purge --group) → history (finished jobs, events) → group
```

1. **Memberships** are read fresh for every user request in `10.auth`, never from the 30 s user cache or an MCP
   capability snapshot, so a removal applies to the next request; a failed read is 503 `unavailable`, never 401.
   Long-polls (`wait`) and SSE streams already open may serve an ex-member until they end. A user is in at most 100
   groups and a group has at most 500 members, which bounds every `$in` filter over a caller's spaces.
2. **Access** goes through the ownership helpers of `server/utils/authz.ts` only ([auth](auth.md) §9): lists filter
   with `accessFilter` (users: their spaces; admins: everything; the selectors `group`, `userId` for one personal
   space and `mine` for the caller's own spaces), single documents load with `{_id, spaceId ∈ spacesOf}` (admins
   `{_id}`), and names resolve in one space: a bare name in the caller's personal space (admins too),
   `<group>/<name>` in a group of the caller (admins: any group). The reference lists `listUploads` and
   `listCredentials` filter with `referenceFilter`: one space only, by default the caller's personal space, with `group`
   a group of the caller (admins: any group), with `userId` that user's personal space (admins; users only their own
   id), so a picker shows exactly what a create in that space accepts. Another space's resource is 404, and error
   details never carry ids of spaces the caller cannot access.
3. **Creates and references**: a create lands in the caller's personal space or in a group of the caller
   (`resolveTargetSpace`); a create into a group checks after its insert that the group is not being deleted and
   removes the new document otherwise, which closes the race with `deleteGroup`. A reference inside a create must
   lie in the target space (`spaceRef`): the uploads of a scan or a test run, the git credential of an import or a
   pull, the scans of a script run. A scan's revision is the one cross-space reference: its task may be in any space
   the caller can create in, and the scan lands in the task's space unless `group` names another. Derived
   documents copy their parent's space, and their `userId` is the acting user. A derived document inserted from a
   parent read just before a move follows its parent right after the insert: revisions, test runs and bundles (with
   their jobs) through `followTaskSpace`, workers, exports and the jobs of a scan through `followScanSpace` (write,
   then read the parent again until its space is stable). Placement also realigns a worker whose space differs from
   its scan's in every pass, and a task snapshot counts only when the task, read again after it, is still in the
   snapshotted space and not being moved.
4. **Policies per space** (`spacePolicy`, `server/utils/spaces.ts`): a personal space takes `canRunPrivileged` and
   `maxWorkers` from its user (never privileged while the user is banned), a group space from its group. Placement
   caps the active workers of each space and leaves the workers of a missing user or group pending (reasons
   `userMaxWorkers`, `groupMaxWorkers`). The storage quota,
   the workspace cap and the per-space job caps are measured per space; helper slots count per acting user. Bans,
   lockouts and the user purge act on the user's personal space only: the purge first removes the user from every
   group, and the group resources the user created stay with the group.
5. **Moves** (`moveTask`, `moveScript`, `moveScan`, `moveUpload`, `moveCredential`, body `{group}`, null = the
   mover's own personal space; no MCP tools): the mover must access the resource and be able to create in the target.
   A task or script move sets the new space and a `moving` marker in one conditional update (the unique
   `{spaceId, name}` index reserves the name), renames the folder with the whole-volume helper `move` under the
   exclusive locks of both spaces, taken in sorted order (a rename across two subpath mounts fails with `EXDEV`),
   cascades the space to its revisions, test runs and bundles, or its script runs, and their jobs, then clears the
   marker. Only refusals that prove the folder did not move roll the move back; a crash or a folder move with an
   unknown outcome leaves the marker, which the tasks GC or the scripts GC takes over once it is stale and then
   finishes or rolls back ([tasks](tasks.md) §13.1, [scripts](scripts.md) §6.10). A task's scans stay
   in their spaces. Scan, upload and credential moves change metadata only (§11.3). Every move writes `<kind>.moved`
   into the new space; the creator never changes, and the members of the old space lose access at once. A taken
   name or folder, a resource being moved or deleted, an active script run, and an upload or credential still used
   outside the target space refuse the move with 409 ([api](api.md)).
6. **Editor**: an editor mounts the group workspaces of the user's memberships at its start (§7), so a group the user
   joins later shows only after a restart (`getEditor.restartRequired`). Removal from a mounted group, or its
   deletion, stops the running editor synchronously through the `editor` membership hook (stop reason
   `groupsChanged`), because a bind mount outlives the membership; the reaper stops an editor whose mounted groups
   are no longer all memberships as a backstop ([editor](editor.md) §6).
7. **Deletion**: `deleteGroup` answers 409 `groupInUse` with counts while the space holds tasks, scripts, scans,
   uploads or credentials, without marking the group; otherwise it marks the group (`deletingAt`, invisible to members
   from then on) and counts again (a document that appeared meanwhile clears the mark and gives 409), and the
   `groupDelete` job (reconciler, one at a time) stops the members' editors, purges `groups/<groupId>`, deletes the
   space's finished jobs and its events, and deletes the group. A failure clears the mark, so the group reappears.

### 11.11 Disclaimer page, opt-out requests and enforcement

```
admin      updateDisclaimer {enabled?, format?, title?, content?, revision?} → meta disclaimer (revision + 1)
visitor    https://<disclaimer host>/ ─► Traefik disclaimer.<domain> │ tunnel route │ SCANTOR_DISCLAIMER_PORT
           ─► orchestrator:3002 (disclaimer listener; only while SCANTOR_DISCLAIMER_URL is set)
           host name ≠ disclaimer host → 421 │ GET limiter → published ? page (cached per revision) : 404
POST /opt-out  burst limiter → sandbox or scripts peer 403 → Origin / Sec-Fetch-Site 403 → urlencoded, ≤ 64 KiB
           → parse (400, values kept) → honeypot (200, nothing stored) → submitOptOutRequest
           (per client network and block per hour → 429; 1000 pending → 503) → optOutRequests.insert pending
           → optOut.requested (at most once per 15 min) → job optOutPreview → 200 with the reference
reconciler opt-out-refresh loop (15 s, lock optOutRefresh) → job optOutPreview (pending requests without preview)
           → job optOutRefresh (daily full; after every change; pending and failed resolutions)
admin      approveOptOutRequest {targets?, note?, confirm?} → master hosts, caps (400), broad selection without
           confirm (422 confirmationRequired) → optOuts.upsert per target → entriesRev + 1 → job optOutRefresh
           → request approved
job        optOutRefresh: resolve domains (A, AAAA), expand AS numbers (RIPEstat) → compile: aggregate,
           caps by exclusion, minus the master's addresses → meta optOutBlocklist {revision, requiredRevision,
           sha256} → changed: assignmentsRev + 1 on every node, long-polls woken
daemon     assignments optOut {revision, requiredRevision, sha256, enforcement} │ null → GET /api/node/opt-out
           → netpol helper: nft -f - (table inet scantor_optout on the worker bridges)
           → node resolver: --opt-out-domains (replaced only when the domain list changes)
           → hello / status info.optOut {state, revision, sha256, v4, v6, domains, error, networks}
strict     placement: only nodes reporting applied with revision ≥ requiredRevision (optOutNotApplied)
           daemon: no worker start until its table covers it │ test runs: wait for the built-in node
```

1. **Publishing.** The disclaimer listener runs only while `SCANTOR_DISCLAIMER_URL` is set; its host name differs
   from every other host name of the master, and the listener answers only that host name (421 otherwise; ports are
   ignored, because Traefik, the tunnel and the direct port reach it on different ports). The page is **published**
   while the URL is set, an admin enabled it and the content is not empty; the opt-out form is **active** while the
   page is published and its content contains `{{optOutForm}}`. Approved opt-outs stay enforced whatever the page
   does: removing the placeholder or the page never re-exposes anyone who opted out, and admins create opt-outs
   directly with or without a disclaimer URL.
2. **Rendering.** Markdown is rendered with `marked` inside a built-in, script-free layout with the title; HTML is
   served as the admin's complete document. Raw HTML is not sanitized (admins write it); the page's own CSP has no
   `script-src`, so no script ever runs. The placeholders are replaced after rendering: `{{optOutForm}}` by the form or
   the outcome of a submission (first occurrence only), `{{disclaimerUrl}}` and `{{visitorIp}}` by escaped values.
   The rendered page is cached per revision, so an anonymous request costs one substitution pass ([api](api.md) §9).
3. **Submissions** are anonymous ([security](security.md) T26): the burst limiter runs before any other work, peers
   inside `scantor-sandbox` and `scantor-scripts` (task code, editor terminals, script runs) are refused, a cross-site `Sec-Fetch-Site` or a foreign `Origin` is refused,
   bodies are urlencoded and capped at 64 KiB, and the accepted requests are limited per client network (IPv4 address,
   IPv6 /64) and per block (IPv4 /24, IPv6 /48) per hour (`SCANTOR_OPT_OUT_SUBMISSION_LIMIT`), with at most 1000
   pending requests; the limits are counted again after the insert, so concurrent submissions never all pass. A request stores the canonical targets, the optional contact data, the client address with its
   network and block, and the user agent; decided requests expire after `SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS`. No
   answer reveals whether a target is already opted out or is a host of the master.
4. **Review.** Admins see every request with previews (the addresses a domain resolves to and whether its CNAME
   chain leaves it, the number of prefixes of an AS number, the IPv4 addresses a target covers, a master host it
   covers; counts only, never an AS number's prefixes),
   computed by the budgeted `optOutPreview` job so that anonymous input never delays a compile. An approval selects
   all or some targets, decides per domain whether its addresses are blocked too (off by default when the CNAME chain
   leaves the domain), and needs `confirm: true` for a broad selection (more than 65 536 IPv4 addresses, an IPv6 range
   shorter than /32, any AS number). Targets that cover a master host are refused, and so is anything beyond the
   aggregate caps of the blocklist. Admins reject requests with a note, delete them, and delete every pending request
   of one client block at once.
5. **Refresh and compile.** The `optOutRefresh` job resolves domains and expands AS numbers daily and after every
   change; what each successful lookup keeps is compiled without an admin step (the owner of an opted-out domain can
   only make scantor scan less). It never shrinks on one observation: a failed lookup keeps the previous data per
   family, and an empty answer replaces non-empty data only after it persisted (20 h for a domain family, 1 h for an
   AS number). The compile aggregates the prefixes, excludes the largest domain and AS-number contributors while a cap
   is exceeded, and subtracts the master hosts' current addresses, so the blocklist never blocks the master. A new
   `sha256` increments `revision`; `requiredRevision` advances only when the address set grows and returns to null
   when no address remains, so removals and domain-only changes never gate anything ([data model](data-model.md)
   §4.16).
6. **Delivery.** Assignments carry the descriptor (null while the blocklist is empty); a daemon fetches the full
   list from `GET /api/node/opt-out` when the revision changes, keeps it across sessions, and passes it to its netpol
   helper and its node resolver. A restarted daemon leaves the installed table and the running resolver untouched
   until its first assignments response tells it the current list ([nodes](nodes.md) §9.4).
7. **Enforcement.** The opt-out table rejects worker packets to the blocklist's prefixes (`EHOSTUNREACH`, errno 113;
   beyond the kernel's ICMP rate limit a silent drop) and the node resolver answers NXDOMAIN with EDE 15 for opted-out
   names. In `strict` mode (`SCANTOR_OPT_OUT_ENFORCEMENT`) placement uses only nodes whose report enforces
   `requiredRevision` (pending reason `optOutNotApplied`), a daemon starts a worker container (creates it, restarts it
   after an exit, starts a created one) only once its table covers its current bridges at that revision, and test
   runs wait for the built-in node while it is online with a current report that enforces the revision (at most
   120 s, then a `platform` error; checked again, with another wait of up to 120 s, right before the container
   starts); `bestEffort` drops these gates and leaves the warnings. Running workers keep running when their node later
   stops enforcing (one that exits is not started again until the node enforces again); DNS refusal never gates.
8. **Task code** gets the published disclaimer URL as `SCANTOR_DISCLAIMER_URL` (bootstrap `disclaimer`, the test run's
   local spec, the CLI's variable in a local `dev run`, the recipient's `-e` in bundle runs); the runtime removes an
   image's own value, and a bundle resets it in its own image, so task code cannot claim another page. Bundle runs and
   a local `scantor dev run` are not enforced, and neither are BuildKit `RUN` steps, host-network containers or the
   node resolver's own queries ([security](security.md) §9). `scantor dev run --remote` and the editor's `dev run`
   are test runs: they get the master's URL, are covered by the built-in node's table and wait in strict mode.

### 11.12 Parquet exports and export links

```
exportScan {format: parquet, filter?, afterSeq?}         (UI export dialog, CLI export --format parquet, MCP export_scan)
  → fields refused (400) → filter checked → queued, running or ready parquet exports of the scan
    ≥ SCANTOR_EXPORT_PARQUET_MAX_PER_SCAN → 409 exportLimitReached
  → exports.insert (queued, key exports/<scanId>/<exportId>/, linkEpoch 0, empty parquet state)
    + job export (maxAttempts 8) → 201
jobs runner (reconciler, export kind; stopping the runner refunds the attempt)
  → running → first start only: source-<id>.json (the revision's analysisConfig and result schemas and fileRefPaths,
    or none; the scan's secretPaths; a random id per write, guarded commit, the loser deletes its own) and untilSeq =
    the scan's highest seq; later starts check the snapshot's SHA-256
  → per part n, resuming at parquet.partCount after parquet.lastSeq:
       export writer slot (ExportWriterSlots.tryAcquire; none → place in the FIFO, cursor saved, JobDeferredError 15 s;
       a released slot wakes the job of the export at the head)
       → analyses after lastSeq up to untilSeq that match the filter, as masked rows (Analysis − userId,
         files[].path for listed files), until SCANTOR_EXPORT_PARQUET_PART_ROWS rows, 1 GiB of row lines
         or SCANTOR_EXPORT_PARQUET_PART_FILES listed files, or the end of a seq range after half the part's hour of
         reading (feed budget; parquet.lastSeq = the read-through seq)
       → scantor exports write-parquet - --output-fd 3 --files-fd 4 --events ndjson   (stdin: header, rows)
            fd 3 → tables/analyses/part-<n5>-<writeId>.parquet   fd 4 → tables/files/part-<n5>-<writeId>.parquet
       → lists/files-<n5>-<writeId>.{txt,aria2,sha256} (only for a part with listed files)
       → registerPart: $push guarded by $size n and state running, totals $inc
            (refused → own objects deleted, lease checked, the export read again: stop when not running,
             continue after another handler's parts, else retry)
  → finalize: parquet.manifestInputs frozen once → manifest.json → SHA256SUMS → index.txt, index.aria2
    (a lease check before each and before the ready update) → ready
getExportLinks (web UI "Download links", CLI exports links | download; x-mcp false) → the caller's link, logged
wget, aria2c, scantor exports download
  → GET|HEAD <public URL>/dl/<exportId>/sdl_<token>/{o/<object path> | <file seal>/files/<seq>/<fileId>/<safeName>}
  → /dl: limiter (429) → method (405) → grammar, token MAC, object path or file seal MAC (404, no read yet)
  → access decision, cached 5 s (410 exportGone) → 302, empty body
  → presigned GET or HEAD of SCANTOR_S3_PUBLIC_URL, 10 minutes, attachment → bytes from RustFS
```

1. **Schema snapshot.** The first start of a parquet export stores `source-<id>.json` under its prefix (a random id
   per write, committed with a guarded update; a handler that loses the commit deletes its own key and uses the
   winner's): the analysis
   config and result schemas and the FileRef paths of the scan's revision (`schemaSource: none` without a revision or
   describe output), the scan's own secret paths, and the scan's highest seq as `untilSeq`. Every part types its
   columns from this snapshot, so all parts of an export share one Parquet schema even when the revision is deleted
   meanwhile, and analyses added after the first start are never exported ([data model](data-model.md) §4.14.2). The
   snapshot is internal and never served.
2. **Parts and fencing.** A part covers one seq range of both export tables and closes after the analysis at which a
   bound is reached (`SCANTOR_EXPORT_PARQUET_PART_ROWS`, 1 GiB of row lines, `SCANTOR_EXPORT_PARQUET_PART_FILES` listed
   files), or at the end of a seq range once it has read analyses for half its hour (the feed budget), and the next
   part starts after that range (`parquet.lastSeq` is the read-through seq), so a sparse unindexed filter never scans
   the same range again; an export without analyses writes one empty part 0. Every object of a write carries a random
   `writeId`, and a part counts only once `registerPart` pushed it with the number of committed parts as its guard
   (and the export still `running`), so a handler that lost its lease can neither overwrite nor commit a part a newer
   handler committed; it deletes what it wrote, checks its lease and reads the export again: it stops when the export
   is no longer running, continues after the parts another handler committed, and retries otherwise. The document's
   parts are the truth and the job cursor `{afterSeq, part}` is advisory: a restarted job resumes at the next part,
   and a half-written part is written again under a new `writeId`. Deleting an export, its scan or its user first
   stops its writes (`stopExportWrites`: `queued` and `running` become `failed`, their jobs are cancelled), so no
   late handler commits or turns `ready` after its objects went; a failed parquet export loses its objects at once
   (`onFailed`; the lifecycle rule is the backstop).
3. **Export writer.** One `scantor exports write-parquet` subprocess per part (a hidden command of the one binary,
   D1), in at most `SCANTOR_EXPORT_PARQUET_WRITERS` writer slots per orchestrator process; an export without a free
   slot keeps its place in a FIFO and a released slot wakes the job of the export that waited longest, so the parts of
   different exports interleave; JSONL and CSV exports never wait for a writer slot and keep 4 export job slots (the
   kind runs `SCANTOR_EXPORT_PARQUET_WRITERS` + 4 jobs per process). Rows are masked in the orchestrator before the writer
   sees them, the writer gets no key or credential, runs with `GOMEMLIMIT` (`SCANTOR_EXPORT_PARQUET_WRITER_MEMORY`) and
   two threads, and an hour of wall clock per part. Invalid input (exit 2 with the writer's failed result) fails the
   export (`exportWriterFailed`), and
   so does a part whose column tree differs from part 0's; a kill, a timeout, a count mismatch, an S3 or MongoDB error
   retries the part (eight attempts, the last failure naming `SCANTOR_EXPORT_PARQUET_WRITER_MEMORY` when the writer was
   killed).
4. **Finalize and the chain of trust.** The export manifest, then `SHA256SUMS` (the hash of the manifest, every table
   part and every download list), then the index lists, which name `SHA256SUMS` with its hash. `getExportLinks.sums`
   (an authenticated API answer) anchors `SHA256SUMS`, and `getExport.parquet.manifest.sha256` anchors the manifest;
   everything else is verified from them. Nothing of the finalize step's time enters these objects, and the first
   finalize freezes what the manifest takes from outside the document (the scan block, `confirmed`, the build version,
   the part bounds, the files origin) into `parquet.manifestInputs`, so a finalize that runs again writes the same
   bytes. A lease check precedes the `ready` update.
5. **Export links.** `getExportLinks` mints the caller's link token for the export's current `linkEpoch` on every
   call (deterministic, never stored) and logs the issuance with the user. The token carries the user id and the epoch
   under a 128-bit MAC (HKDF label `export-link`, §9); the MAC's domain also records whether the caller had admin
   power (`export-link-admin/v1`). Below the link, `o/<path>` names the export's own objects
   (the schema snapshot never) and `<seal>/files/<seq>/<fileId>/<safeName>` one listed file: the file seal, minted only by
   the job for files of the export's selection, carries the file's `executionId` under a MAC over export, seq,
   execution, file and safe name. Links appear nowhere else: not in `getExport`, `listExports`, MCP, the tables, the
   export manifest or the download lists, whose lines are relative.
6. **`/dl`.** A method-less catch-all route outside `/api`, so no principal, operation registry or OpenAPI entry is
   involved. It checks every MAC before any database read: a malformed or forged link is 404 (`no download at this
   link`, the path never echoed) and costs no read. Then the access decision, made with fresh reads and cached for
   5 s per export, user, epoch and admin power, negative answers too: the export is a ready parquet export whose
   `expiresAt` has not passed, whose epoch is the token's and whose stored key is its own prefix under its own scan,
   its scan is not being deleted, its space is active (a personal space whose user exists and is not banned, a group
   that is not being deleted), and the token's user exists, is not banned and is the personal owner, a live member of
   the group, or an admin whose link was minted with admin power (`loadOwned`'s rule: an admin's editor key mints a
   plain link). A link that fails it is 410 `exportGone`; only a
   holder of a once-valid link can tell 404 from 410. Success is an empty-body 302 to a presigned GET (attachment,
   `application/octet-stream`) or HEAD of the key built from MAC-verified parts and the export's prefix or scan, valid
   10 minutes; the object's existence is not checked, RustFS answers 404 itself. 404 and 410 count as failures of the
   client network (IPv4 address, IPv6 /64): beyond 60 a minute it gets 429.
7. **Revocation.** `revokeExportLinks` increments `linkEpoch`, which ends every link of the export at its next
   request; a group removal, a group deletion, a scan move out of the user's spaces, an export or scan deletion, a ban
   and an admin demotion end a link at its next access decision. The membership and lockout hooks `export-links`,
   `revokeExportLinks` and `deleteExport` flush the decisions cached in their process at once; elsewhere the cache's 5 s TTL (plus the 30 s user cache for bans
   and role changes) bounds the lag, and presigned URLs already handed out live up to 10 minutes
   ([security](security.md) R43).
8. **Download lists and tools.** The lists are static, relative and free of secrets, so a downloaded or republished
   tree never holds a working link, revocation never rewrites a list, and a changed `SCANTOR_PUBLIC_URL` does not
   stale them. wget gets the secret base with `-B` and `--cut-dirs=4`, aria2c through `sed`, and `scantor exports
   download` fetches the links itself, checks every object against `SHA256SUMS` and resumes partial files with HTTP
   ranges. Every list line is built from a fixed alphabet and checked against one grammar (`shared/utils/export-paths.ts`,
   Go `internal/exporttables/paths.go`, corpus `tests/corpora/export-paths.json`), so no list carries a URL, an option
   or a dot segment; forged FileRefs (a stored key the server did not derive, a file id that is not a uuid v4, a
   duplicate id) stay unlisted.
9. **Tunnel.** `/dl` is refused through the tunnel (404): Cloudflare's 100 MB and 125 s limits do not fit downloads,
   and the redirect targets the S3 public URL anyway. `getExportLinks` works there and returns links on the public URL;
   the UI says where they work.
10. **Deletion and retention.** A parquet export's stored key is its prefix: `deleteExport`, the `scanDelete` job and
    the user purge delete the whole prefix, and only after it matched `exports/<scanId>/<exportId>/` with the export's
    own id. The scan's files stay until the scan is deleted. `expiresAt` counts from the creation, like the `exports/`
    lifecycle rule, so a long export has less time left once ready ([data model](data-model.md) §4.14, §9).

## 12. Key decisions

| # | Decision | Rationale |
|---|---|---|
| D1 | One static Go binary implements CLI, node daemon, runtime, task pipeline and workspace helpers. | One implementation of every task-folder and container operation; local validate equals server publish. |
| D2 | The runtime is injected by the consumer, never baked into base images. | Runtime fixes reach old revisions; only the small connector protocol needs compatibility (N, N−1). |
| D3 | Templates are implemented once in Go; connectors ship typed proxies. | No triplicated HTTP/parsing logic; a new language needs only a connector and a base image. |
| D4 | `schemas/languages.json` + base image ENV contract hold all language knowledge. | No language switch in runtime, CLI or orchestrator. |
| D5 | Per-scan quorum queue + per-scan RabbitMQ user with HMAC password. | Per-scan permissions, backpressure via `x-max-length`, deleting the user is a reliable kill switch, nothing to store. |
| D6 | Retries via native delayed delivery (`x-opt-delivery-time`), ack-after-publish, runtime never rejects. | No delay-tier topology; delivery-limit stays a backstop for container death only. |
| D7 | One channel + consumer with prefetch 1 per process slot. | A consumer timeout or cancel affects one analysis; live resize opens/closes channels. |
| D8 | Analyses keyed `<scanId>-<seq>`, guarded upserts with `round`, recount is authoritative, completion is one conditional update. | Exactly-once effect under at-least-once delivery, crash-safe completion, retry-failed without races. |
| D9 | Intent-only API handlers, a level-triggered reconciler, resumable leased jobs, lease locks. | Crash safety across Mongo, RabbitMQ and Docker side effects; safe if a second replica ever runs. |
| D10 | Nodes connect outbound only via HTTP long-poll; status every 10 s; offline after a timeout. | Works behind firewalls; no WebSocket state; simple reconciliation. |
| D11 | Registry native token auth with the orchestrator as token server; pulls by digest; no `/v2` proxy. | Blobs never pass through Node; per-assignment pull grants. |
| D12 | Worker tokens, AMQP passwords and the built-in node token are HMAC/HKDF-derived from `SCANTOR_SECRET`. | Nothing secret to store, rotate or leak from the database. |
| D13 | The orchestrator process never touches workspace content; throwaway helper containers do. | Tar/zip slip, symlink and git CVEs cannot reach the process holding the Docker socket and root credentials. |
| D14 | Editor on a separate origin served by a dedicated orchestrator listener (container port 3001), code-server on a unix socket only, reachable by its user only, rotating `editor` API key that never carries admin power. | Workspace JS cannot ride the dashboard session; nothing listens on a network; nothing but the editor is reachable on the editor origin. |
| D15 | better-auth with the Mongo adapter (string uuid ids), `disableSignUp`, setup token for the first admin. | Proven auth stack; no open registration; no setup takeover. |
| D16 | MCP tools generated from OpenAPI and curated with `x-mcp`, without a fixed cap ([mcp](mcp.md) §10 decision 12); OAuth scopes `scantor:read`, `scantor:write`, `scantor:admin`. | One source of truth; good tool selection; least privilege for agents. |
| D17 | MongoDB single-node replica set with `--noscripting`; user queries via a read-only user with a recursive allowlist. | Transactions and change streams; no server-side JS; no cross-tenant query escapes. |
| D18 | Test runs are a platform feature (draft images, local mode). | Browser editor and MCP agents can test without publishing or local Docker. |
| D19 | The connector is the authoritative validator; ajv runs only at scan and test-run start (with defaults), and the UI validates forms in the browser for feedback only (`@cfworker/json-schema`, [ui](ui.md) §6.1). | No double validation per analysis; the scan records exactly what ran. |
| D20 | Restart clones into a new scan; delete is tombstoned. | No id reuse, no mixing of old and new in-flight messages, no resurrection by late results. |
| D21 | All platform JSON is camelCase; ids are uuid v4 strings except analysis ids. | One convention across TS, Go, Python and Mongo. |
| D22 | Environment-only configuration, documented only in `.env.example`; insecure dev secrets refused in public deployments. Two exceptions exist: daemon overrides (D27), admin-set, per daemon instance, never persisted on the node; and admin-managed instance data (D29), the disclaimer content and the opt-out list, stored in MongoDB and changed through the API. | Project rule; secure by default. |
| D23 | Scripts are revision-less folders run on the master in one container per run, on an internal network with a run-scoped token, reading scans through a dedicated streaming API. | Evaluations iterate quickly on large data sets at internal bandwidth; the container can read only the chosen scans of its script's space and reach nothing else ([scripts](scripts.md) §15). |
| D24 | Bundles bake the runtime into a derived revision image, a deliberate exception to D2. | A recipient has only Docker, so nothing could inject the runtime; the bundle records `scantorVersion`, a create rebuilds when it differs from the orchestrator's, and runtime fixes reach a bundle only when it is recreated ([runtime](runtime.md) §15.7). |
| D25 | An optional Cloudflare Tunnel serves only the dashboard, the REST API and `/mcp` at a second https origin, `SCANTOR_TUNNEL_URL` (and, with a second route to `orchestrator:3002`, the disclaimer page, D29). Its route targets `orchestrator:3000`, never Traefik, and cloudflared shares a network (`scantor-tunnel`) with the orchestrator alone; a tunnel request is recognised by socket peer and `Host` together; better-auth runs one instance per origin. | A master behind a firewall becomes reachable for users and web-hosted MCP clients without open ports, while the editor, S3, the registry, AMQP, the admin tools and the nodes stay on their own URLs. Per-origin instances keep the issuer, MCP resource, CSRF origin and passkey rpID exact for each origin. Traefik's entrypoints overwrite `X-Forwarded-For`, so a route through Traefik would lose the client address (§11.9). The tunnel's routes live in the Cloudflare account, out of scantor's sight, so the network, not the route, bounds what the tunnel can reach. |
| D26 | Every node runs one node resolver: a host-network container of the daemon's own image (`scantor node resolver serve`, zdns linked into the single binary) bound only to port 53 of the worker network's gateway, in mode `recursive` (upstream servers), `iterative` (from the root servers) or `disabled` (Docker's DNS). Workers created while it is `ready` get it as their only `HostConfig.Dns` server, fixed for their life; the master's endpoint hosts and private names go through the host nameservers. Its health gates its blue/green replacement and the worker DNS choice, the one exception to "health is informational". | Thousands of worker processes per cluster share one cache and one fan-out per node instead of one stub per process, iterative mode gives scans resolution independent of a provider, and the upstream rate limits keep a fast scan from being blocked. Readiness requires a working upstream check and a probe through the workers' own path, so a firewalled node or a mistyped upstream falls back to Docker's DNS instead of failing every lookup. Port 53 is forced because Docker's `Dns` has no port; binding only the gateway never opens a resolver on the LAN. |
| D27 | Daemon overrides: an admin replaces selected values of the daemon configuration (worker limits and settings, log level, every `dns.*` value) of one running daemon instance through `PATCH /api/nodes/{nodeId}/daemon-overrides`; they reach the daemon with its assignments and end when the instance stops (a hello with a new instance clears them). The daemon reports its whole daemon configuration (values and sources, never secrets), and the node operator limits the overridable keys with `SCANTOR_NODE_OVERRIDES`. | Admins tune capacity and name resolution of running nodes from the UI, the CLI or an agent without touching the node host, while the node's environment stays the operator's persistent source of truth: a restart restores it, security variables are never overridable, and an operator can refuse overrides entirely. |
| D28 | Spaces and groups (§2.7, §11.10): every task, script, scan, upload and git credential lives in exactly one space, the personal space of a user or the group space of an admin-managed group whose members all have the same access. Documents carry an internal `spaceId` (the user id or the group id) and `groupId`; derived documents carry their parent's, and `userId` stays the immutable creator. Authorization, caps, quotas, notifications and purges key on the space, never on `userId`. A reference in a create must lie in the target space. A group's tasks and scripts live in its own group workspace with names unique per group and are addressed as `<group>/<name>`. Group resources outlive their creator, and a group that holds resources cannot be deleted. Members and admins move a resource into another space they may create in, and its derived documents follow. | Sharing without copying: a group's tasks, revisions, scans and results stay one set of documents that every current member reaches, and leaving a group revokes access with the next request. One `spaceId` field keeps every access check a single indexed equality or `$in` over the caller's spaces in the one place that decides access (`authz.ts`), with the 404 rule unchanged; the extra `groupId` tells a group space from a personal one without a lookup. Keeping `userId` as the creator preserves the creator in every view, the analyses query scope (`{scanId, userId}`) and the immutability of `userId` ([data model](data-model.md) §7, invariant 10), while nothing authorizes by it. Same-space references keep one space's code from reading another space's uploads or pulling with another space's git token. A separate group workspace, not a folder in a member's workspace, keeps group code alive when its creator leaves and gives each group its own cap and lock. Resources outliving their creator keep a member's departure or deletion from breaking the group's work. Moves rebind instead of copying, so revisions, test runs, bundles, script runs and results move with one metadata cascade plus at most one folder rename. |
| D29 | Admin-managed instance data: the disclaimer content (enabled, format, title, content, with an optimistic `revision`) and the opt-out list live in MongoDB (`meta` `disclaimer`, `optOuts`, `optOutRequests`) and change only through the admin API (dashboard, CLI, MCP), a second exception to environment-only configuration next to daemon overrides (D27). The deployment-shaped values stay in the environment: `SCANTOR_DISCLAIMER_URL` (the page's own host, served by a dedicated listener on container port 3002 like the editor's, D14), the enforcement mode, the opt-out refresh's DNS servers and RIPEstat URL, the request retention and the submission limit. | Operators of scanned hosts write in at any time, and admins must answer them from the dashboard or an agent without a redeploy; an opt-out list that changes with every approval is data, not configuration. Keeping the URL, the mode and the data sources in the environment keeps the attack surface (a public listener, a host name, an enforcement weakening) under the operator's control and visible in `.env`. A host of its own and a dedicated listener keep the anonymous page off the dashboard origin: no session cookie, no `/api`, no SPA, its own CSP without scripts, and 421 for every other host on both listeners. |
| D30 | Opt-out enforcement: the orchestrator compiles the opt-out list into one blocklist (aggregated prefixes and domain names with a `revision`, a `requiredRevision` that advances only when the address coverage grows, and a `sha256`), delivers its descriptor with the assignments and the list at `GET /api/node/opt-out`; every node daemon installs it as the nftables table `inet scantor_optout` on its worker bridges through the netpol helper (input on stdin) and hands the domains to its node resolver, which refuses them; daemons report `info.optOut`. `SCANTOR_OPT_OUT_ENFORCEMENT=strict` gates placement (`optOutNotApplied`), worker starts on the daemon and test runs on the nodes' reports; `bestEffort` only warns. | One compile in one place keeps every node on the same, bounded list, and a revision makes "enforces at least this list" a single comparison in placement and in the daemon. nftables interval sets match hundreds of thousands of prefixes in one lookup and replace atomically in one transaction, which `DOCKER-USER` rules per prefix cannot. Matching the worker bridges, not addresses or containers, covers every container on them, including editors and test runs, and leaves the host and the platform's own traffic alone; the exempt sets and the compile's subtraction of the master's addresses keep an opt-out from cutting the platform off. Gating only on growing coverage means a removal never stops a scan. `strict` closes every window in which a node that does not enforce the list could scan, because a deployment must never scan a target that opted out; `bestEffort` serves deployments with nodes that cannot apply nftables (rootless Docker with a detached network namespace). |
| D31 | Node metrics: every node daemon measures its host (CPU, memory and load from its own `/proc`, which no namespace virtualises, read with `prometheus/procfs`, the parser of the Prometheus node_exporter; the engine's storage filesystem through `statfs("/")`) and its workers (one-shot calls of the Docker stats API, at most every 10 s), and sends the result with each status (`metrics`, `workerMetrics`) from a snapshot the heartbeat only loads. The host's network traffic comes from the metrics helper, one host-network container of the daemon's own image (`scantor node metrics serve`, user 65534, no capability, mount, port or credential), which prints its samples to its log, where the daemon reads them; it is removed when the daemon stops. On the master, the orchestrator parses the `metrics` and `workerMetrics` of a status apart from the heartbeat (an invalid report is stored as null, never a refused status), keeps the latest sample on the node (`Node.metrics`, written in the status's lease-conditional update), adds one document per new sample to the TTL collection `nodeMetrics` (`SCANTOR_NODE_METRICS_RETENTION`), keeps the usage of each worker in the memory of the `api` component, serves the history averaged per time step (`getNodeMetrics`) and everything the node canvas shows in one read (`getNodeOverview`, including the master's compose services read through its Docker socket), asks every node for the live interval (`SCANTOR_NODE_LIVE_STATUS_INTERVAL`) for a minute after such a read, and re-exports the latest values as Prometheus gauges ([nodes](nodes.md) §7.2, [api](api.md) §4.17). | Every node, also behind a firewall, reports its load with a daemon upgrade alone: no join or compose change, no new image or registry, no listener a worker could reach on the host's addresses, and no host mount (node_exporter's `/` bind with `rslave` fails on Docker Desktop). Reading `/proc` in Go costs no binary size (procfs is linked through zdns already), and the host part of a status is about a kilobyte instead of node_exporter's 100 KB of text per scrape of a large host. Only the network counters need the host network namespace, so only they need a helper, and one without any privilege; a helper without state is cheaper to recreate than to adopt. The values describe what containers of the node's engine see, which differs per setup (rootless, DinD, LXC, Docker Desktop, [nodes](nodes.md) §6.13.4). Riding the status needs no new route, lease check or body limit, and the lenient parse keeps a malformed report from taking a node offline. A TTL collection survives orchestrator restarts and bounds itself without a pruner, and averaging in MongoDB bounds every read whatever the status interval was. Worker usage changes with every status and matters only while someone looks, so it never reaches MongoDB. The live interval gives a watched canvas fresh samples without raising the load of deployments nobody watches. The Prometheus families let operators chart every node with their own tools without reaching the nodes. |
| D32 | Node allocations and scan node limits: per scan and node, an admin keeps a number of the scan's runners on the node (node allocation) and caps them there (scan node limit), in the top-level scan field `nodeAllocations` (≤ 64 nodes, set through `updateScanNodeAllocations` or an admin's `startScan`, never copied by a restart). Placement fills the allocations with allocated runners that wait for their nodes instead of falling back, keeps every other runner within the limits, applies every filter to both, and drains the runners above a lowered limit and, when an allocation grows or moves, the floating runners beyond `settings.workers` minus the allocations (lowering an allocation alone drains nothing; a scan node limit moves runners off a node), the one intent-driven exception to "no rebalancing". | Operators split a scan across chosen nodes (a measurement from several vantage points, a node with a better uplink, a node kept free for other work) without separate pools per scan, while automatic placement keeps the rest. Admin intent stays out of `settings`, which members set, restarts clone and manifests and bundles carry. Waiting instead of falling back keeps an allocation meaningful; running every filter for allocated runners keeps pools separating trust levels ([security](security.md) MC-7) and the space caps in force; draining (never moving) healthy workers keeps `nodeId` set once. |
| D33 | Parquet exports type the analyses from a schema snapshot and link the scan's files instead of copying them: a hidden `scantor exports write-parquet` subprocess (parquet-go, only importer `internal/exporttables`) writes resumable, fenced parts; per-user export links (HKDF `export-link`, MAC checked before any read, access checked at request time) and job-minted file seals redirect to fresh 10-minute presigned URLs; download lists are relative and secret-free (§11.12). | Millions of analyses with hundreds of GB of files need typed, columnar tables for DuckDB, Polars and pandas and a download that resumes, verifies and runs with stock tools; copying the files would double the storage. The writer runs in the one static binary (D1), off the API event loop and outside the orchestrator's heap, streams to non-seekable outputs and returns its memory at exit, at the cost of about 6 MB per binary instead of DuckDB's native library in the process that holds the Docker socket. The snapshot keeps every part's Parquet schema identical even when the revision is deleted mid-export, and values that do not fit their typed column keep their whole masked value in `configJson`/`resultJson`, so nothing is lost. Committing parts with a guarded `$push` under per-write object names makes an export of hours resumable and safe against a handler that lost its lease. Per-user tokens carrying their own user and epoch let `/dl` reject forgeries before any read and decide access at the moment of each request, so a removal, ban, move or revocation needs no hook for correctness and leaves other members' links working; file seals restrict a link to the files of the export's selection and let `/dl` build the S3 key without reading an analysis. Relative lists keep the secret out of every downloaded or republished tree, and only `getExportLinks` (not MCP) returns links, so bearer credentials stay out of agent transcripts. |

## 13. Decisions made in this document

These refine decisions.md. The lead's round-1 rulings accepted items 1–4 and 7–12 explicitly; the other
items stand as written. Items 13–16 record round-1 rulings that this document encodes.

1. **HKDF parameters** are fixed as in §9 (salt `scantor-v1`), with additional labels `registry-push`,
   `registry-http`, `config-secrets`, `editor-cookie` and `mongo-query`.
2. **Built-in node token**: the built-in node daemon receives `SCANTOR_SECRET` and
   `SCANTOR_NODE_BUILTIN=true` and derives its own token; it already holds the host Docker socket, so this
   adds no exposure.
3. **Test-run containers** join `scantor-egress` (no platform services, inter-container traffic disabled)
   instead of `scantor-sandbox`; they need no platform access in local mode.
4. **Jobs runner split**: build and test-run jobs run in the `api` component (they stream logs to API
   requests); delete, retry-failed, export, task-delete and user-purge jobs run in the `reconciler`
   component.
5. **Container names and kinds** as in §7; describe/check containers use the prefix `scantor-b-`.
6. **Env value syntax** for durations, byte sizes, booleans and lists as in §10.
7. **Node/daemon version window**: the orchestrator accepts node daemons (and therefore runtimes) of its own
   and the previous minor version; others get 426 `incompatibleVersion` ([api](api.md)).
8. **Image references of the binary** (§4.2): compiled-in `internal/version` defaults, overridden as a pair by
   `SCANTOR_IMAGE_PREFIX`/`SCANTOR_IMAGE_TAG` whenever `SCANTOR_IMAGE_TAG` is non-empty. This merges two
   subsystem proposals: build-time constants ([development](development.md)) alone would make orchestrator
   images built from `main` reference base-image tags that do not exist (their version is a `git describe`
   string), and env-only resolution ([tasks](tasks.md)) would make an unconfigured native CLI depend on
   shell state.
9. **CLI environment** (§10): beyond `SCANTOR_URL`/`SCANTOR_TOKEN` (decisions §9), the CLI honours the mode
   selectors `SCANTOR_DEV_MODE`/`SCANTOR_WORKSPACE`, `SCANTOR_CA_CERT` and optional local-build overrides
   (all listed in the CLI section of `.env.example`); credentials still come only from
   `SCANTOR_URL`/`SCANTOR_TOKEN`.
10. **Editor listener on container port 3001** (adopted from [editor](editor.md) §11.1): deviates from
    decisions §5 ("the orchestrator's port published a second time, Nitro dispatches by Host") because h3
    resolves WebSocket upgrades by path only and its proxy buffers bodies; a separate listener gives a
    byte-level relay and makes "only the editor on the editor origin" structural.
11. **Plaintext transport allowance** includes CGNAT `100.64.0.0/10` and IPv6 ULA besides loopback and
    RFC 1918 (adopted from [nodes](nodes.md) §11), so private overlays such as WireGuard or Tailscale work
    without `SCANTOR_ALLOW_INSECURE_TRANSPORT`.
12. **Shared HKDF test vectors** live with the other shared corpora in `tests/corpora/keys-vectors.json`
    ([testing](testing.md) §2) rather than in `internal/keys/testdata/`.
13. **Worker scratch on disk**: worker containers get no tmpfs on `/tmp`; the runtime's work root
    `/tmp/scantor` lives on the container's disk-backed writable layer (files can be as large as
    `SCANTOR_MAX_FILE_BYTES`), and `tmpFreeBytes` reports that filesystem.
14. **DinD start-up**: the node daemon sets `SCANTOR_DIND=1` on privileged and sysbox workers; the runtime
    then starts `dockerd` from the task image and waits up to 60 s for `/var/run/docker.sock` before
    bootstrapping its connector processes.
15. **Push credential**: `scantor task build --push` receives only the derived `orchestrator` registry
    password, as `SCANTOR_REGISTRY_PUSH_PASSWORD` (name defined here), never `SCANTOR_SECRET`.
16. **Retry-failed scope**: retry-failed resets `failed` and `lost` analyses that still have a stored config;
    `cancelled` analyses are never retried (restart the scan instead).
17. **Snapshot at publish** (§11.1 step 6, matching [tasks](tasks.md) §10): the publish request stores the
    snapshot in S3 before the revision is inserted, and the `revisionBuild` job builds only that stored
    snapshot. The revision's recorded pack hash, its de-duplication and every rebuild after a lease expiry
    therefore refer to the same immutable content, however long the build queue is.
18. **Push notifications** (§11.6): per-user ntfy settings on the operator's single server
    (`SCANTOR_NTFY_URL`), never a user-chosen URL; events reach them through an in-process event sink that
    creates one `notification` job per recipient, so delivery reuses the leases, retries and restart
    safety of the jobs runner instead of a second queue, and the event writers never wait for it.
19. **Script runs** (§11.7): a fourth container family on the master (`scantor-s-*`, kind `scriptRun`) on its own
    compose network `scantor-scripts` (`internal: true`, orchestrator and RustFS attached), a `scriptRun` principal
    and scope bound to the prefix `/api/script-runtime/` and to peers of that network, the HKDF label
    `script-run-token`, and `scantor runtime script` as the container's entrypoint. The jobs runner gains
    `refundAttemptOnStop`, so orchestrator restarts never use up the attempts of a days-long run.
20. **Bundles** (§11.8, D24): a `bundles` collection with one document per revision, a `bundle` job kind in the
    `api` component that shares the build slots, the hidden pipeline step `scantor task bundle` driven like
    `task build` but with the archive on fd 3, and `scantor runtime bundle` as the entrypoint of bundle images.
    No new container kind exists: the bundle image is built by BuildKit on the master and never runs there. The
    two routes are not MCP tools (an archive of hundreds of MB is useless to an agent); the guide `bundles` is an
    MCP resource.
21. **Cloudflare Tunnel** (§11.9, D25): an optional compose service `cloudflared` (profile `cloudflare-tunnel`),
    two variables (`SCANTOR_TUNNEL_URL` for the orchestrator, `SCANTOR_CLOUDFLARE_TUNNEL_TOKEN` for cloudflared
    only), the classification of every dashboard-listener request as public or tunnel in `00.request`
    (`server/utils/tunnel.ts`), the refused prefixes in `01.tunnel`, and one better-auth instance per origin. No
    new principal, scope, route, error code or container kind exists. `/api/runtime/*` is refused through the
    tunnel like the other machine prefixes, because workers reach the master only through the URLs of their
    endpoint profile (§8).
22. **Node resolver** (D26, [nodes](nodes.md) §6.11): two container kinds, `resolver` (`scantor-dns-<nodeId>-<hash12>`,
    identity labels `scantor.node` and `scantor.spec-hash`) and the one-shot `resolverProbe`
    (`scantor-dnsprobe-<nodeId>`), the package `internal/resolver` (the only importer of zdns, and of `zmap/dns` for
    the server), the hidden commands `scantor node resolver serve | healthcheck | probe`, eight `SCANTOR_NODE_DNS_*`
    variables, the hello field `config.endpointHosts` (§8), the optional report `info.resolver` in hello, status
    and the `Node` representation, the node events `node.resolverFailed` and `node.resolverReady`, and three gauges
    `scantor_node_resolver_*` ([deployment](deployment.md) §13.1). The resolver runs with restart policy `no`: the
    daemon restarts it, like workers, and leaves it running when the daemon stops. Test runs, editors, git
    helpers and script runs keep Docker's DNS.
23. **Daemon overrides** (D27, [nodes](nodes.md) §6.12): the overridable keys and their bounds in
    `schemas/daemon-overrides.json` (read by Go and TS, tested against both), the variable `SCANTOR_NODE_OVERRIDES`,
    the node document fields `daemonConfig` and `daemonOverrides` ([data model](data-model.md) §4.8), the
    sub-resource `/api/nodes/{nodeId}/daemon-overrides` (`updateNodeDaemonOverrides`, an admin MCP tool,
    and `deleteNodeDaemonOverrides`), `include=daemonConfig` on `listNodes`, the 409 error code
    `daemonOverridesUnavailable`, the assignments field `daemonOverrides` and the report `daemonConfig` in hello and
    status, and the node events `node.daemonOverridesChanged` and `node.daemonOverridesCleared`. The persistent
    `maxWorkers` of a node record keeps its JSON key and is called the admin worker limit; placement capacity is
    the smaller of the daemon's value (override included) and that limit, so an admin can now raise a node above
    its operator's `SCANTOR_NODE_MAX_WORKERS` unless the operator disallows the `maxWorkers` override.
24. **Spaces and groups** (D28, §2.7, §11.10): the collection `groups` ([data model](data-model.md) §4.22) and the
    space fields `spaceId`/`groupId` on every top-level and derived document, schema version 2 (migration `spaces`:
    backfill and per-space unique indexes, no downgrade), the routes under `/api/groups` (`listGroups` is the only
    MCP tool among them; the others are admin operations, `getGroup` also for members), the five `move<Kind>` routes
    (`x-destructive`, no MCP tools), `getScanRevision` (a scan's pinned revision, read through the scan), the error
    code `groupInUse`, the pending reason `groupMaxWorkers`, the job kind `groupDelete` (reconciler), the events
    `<kind>.moved`, the membership hook seam `registerGroupMembershipHook`, the helper operation `move` and
    `init`/`purge --group`, the editor's groups tmpfs and stop reason `groupsChanged`, the CLI variable
    `SCANTOR_GROUP_WORKSPACES`, and the bound of every `{task}` and `{script}` reference (`QUALIFIED_NAME_MAX_LENGTH`,
    two names and the separator). No new principal, scope, container kind or network exists; the user principal
    gains its memberships, and the scope `owner` now means a user acting on resources of their spaces.
25. **Disclaimer page and opt-outs** (D29, D30, §2.8, §11.11): the collections `optOuts` and `optOutRequests` and the
    `meta` documents `disclaimer` and `optOutBlocklist` ([data model](data-model.md) §4.16, §4.23, §4.24); the
    orchestrator's disclaimer listener on container port 3002 (component `api`, plugin `22.disclaimer.ts`), its
    Traefik router `scantor-disclaimer` (`disclaimer.<SCANTOR_DOMAIN>`, so `disclaimer` joins the fixed Traefik
    subdomains), the ports-overlay port `SCANTOR_DISCLAIMER_PORT` and an optional second tunnel route; the 421 for
    the disclaimer host name on the dashboard listener and, with only a disclaimer URL, for every `cloudflared`
    request there; the routes under `/api/disclaimer`, `/api/opt-outs` and `/api/opt-out-requests` (tags
    `disclaimer` and `opt-outs`, admin scope, 12 admin MCP tools) and the node route `GET /api/node/opt-out`; the
    assignments field `optOut`, the report `info.optOut` in hello, status and the `Node` representation, the resolver
    stats `optOutDomains` and `blocked`, the bootstrap field `disclaimer` and the local-spec field `disclaimerUrl`,
    `InstanceInfo.disclaimer`; the job kinds `optOutRefresh` and `optOutPreview` (reconciler), the lock
    `optOutRefresh`, the job subject kind `optOut`; the pending reason `optOutNotApplied`; the events
    `optOut.requested`, `node.optOutFailed` and `node.optOutApplied` and the admin trigger `optOutRequested`; four
    metrics ([deployment](deployment.md) §13.1); the variables `SCANTOR_DISCLAIMER_URL`, `SCANTOR_DISCLAIMER_PORT`,
    `SCANTOR_OPT_OUT_ENFORCEMENT`, `SCANTOR_OPT_OUT_DNS_SERVERS`, `SCANTOR_OPT_OUT_ASN_URL`,
    `SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS` and `SCANTOR_OPT_OUT_SUBMISSION_LIMIT`; the orchestrator's
    `gw_priority: 1` on `scantor`; the hidden command `scantor node netpol-apply` (stdin), which replaces
    `node egress-apply` in the same container kind `egressHelper`; the node resolver flag `--opt-out-domains`; the
    connector accessors `ctx.disclaimer_url`, `ctx.disclaimerUrl` and `ctx.DisclaimerURL()`; the CLI groups
    `disclaimer` and `opt-outs`; the guide `responsible-scanning`. No new principal, scope, error code, container
    kind or network exists; `confirmationRequired` (422) gains two routes.

26. **Node metrics** (D31, [nodes](nodes.md) §6.13): the container kind `metrics` (`scantor-metrics-<nodeId>`, identity
    labels `scantor.node` and `scantor.spec-hash`, removed with its daemon), the package `internal/hostmetrics`
    (`/proc` readers on `github.com/prometheus/procfs`, now a direct requirement, and the helper's sample line, state
    file and healthcheck), the hidden commands `scantor node metrics serve | healthcheck`, the daemon variable
    `SCANTOR_NODE_METRICS_HELPER` (never a daemon override), `container.OneShotStats` (the first use of the Docker stats
    API), and the optional top-level keys `metrics` and `workerMetrics` of the status body (never in hello). On the
    master: the collection `nodeMetrics` (TTL, `SCANTOR_NODE_METRICS_RETENTION`, [data model](data-model.md) §4.25), the
    field `nodes.metrics` and `Node.metrics`, the in-process store of worker usage, the live interval
    (`SCANTOR_NODE_LIVE_STATUS_INTERVAL`), the admin routes `getNodeMetrics` and `getNodeOverview` (no MCP tools), the
    Prometheus families `scantor_node_cpu_usage_ratio` … `scantor_node_workers_memory_bytes`
    ([deployment](deployment.md) §13.1), and the node canvas of `/admin/nodes` (Vue Flow, [ui](ui.md) §5.15). No new
    image, port, mount, join change or network exists.
27. **Node allocations and scan node limits** (D32, [nodes](nodes.md) §12.9): the top-level scan field `nodeAllocations`
    (at most 64 entries) with the multikey index `{'nodeAllocations.nodeId': 1}` and its change-stream field, the admin
    route `updateScanNodeAllocations` (`PATCH /api/scans/{scanId}/node-allocations`, `x-destructive`, no MCP tool), the
    admin-only `startScan` field `nodeAllocations`, the pending reasons `nodeAllocation` and `scanNodeLimit`, the event
    `scan.nodeAllocationsChanged`, the `deleteNode` cascade, `scantor scans allocate` and the flags `--node-allocation`
    and `--node-limit` of `scans start`, and the mitigation MC-12 ([security](security.md) §6.7). No new collection,
    principal, scope or error code exists.
28. **Opt-out list export and import** (§11.11): the admin routes `exportOptOuts` and `importOptOuts` (no MCP tools),
    the import's bounds in `shared/utils/opt-out-targets.ts` (10 000 entries, 100 reported issues, a 16 MiB body: the
    first JSON route whose cap may lie above `SCANTOR_MAX_REQUEST_BYTES`), and `scantor opt-outs export | import`.
29. **Parquet exports and export links** (D33, §2.9, §11.12): the export format `parquet` (background only;
    `exportScanInline` stays `jsonl`/`csv`), the `exports` fields `linkEpoch` and `parquet` and the prefix `key`
    ([data model](data-model.md) §4.14), the S3 objects below `exports/<scanId>/<exportId>/`, the canonical schemas
    `schemas/export-writer.schema.json` and `schemas/export-manifest.schema.json` (`formatVersion` 1), the package
    `internal/exporttables` (the only importer of `github.com/parquet-go/parquet-go`) and the hidden command
    `scantor exports write-parquet`, the operations `getExportLinks` and `revokeExportLinks` (owner, no MCP tools), the
    moved routes `exports/[exportId]/index.{get,delete}.ts`, the non-API route `/dl/*` (method-less, refused through
    the tunnel, its errors in the JSON envelope, its access lines with `exportId` and `linkUserId`, its metric route
    label `/dl/*`), the error codes `exportLimitReached` (409) and `exportGone` (410), the HKDF label `export-link`, the
    redaction of `sdl_` tokens (TS and Go), the plugin `52.export-links.ts` (membership and lockout hooks
    `export-links`, order 45, which only flush cached decisions), the path grammar `shared/utils/export-paths.ts` with
    its Go twin and the corpus `tests/corpora/export-paths.json`, `refundAttemptOnStop` for the `export` job kind,
    `ExportWriterSlots.tryAcquire(exportId, jobId)` (`services/exports/writer-slots.ts`), the variables `SCANTOR_EXPORT_PARQUET_WRITERS`, `SCANTOR_EXPORT_PARQUET_WRITER_MEMORY`,
    `SCANTOR_EXPORT_PARQUET_MAX_PER_SCAN`, `SCANTOR_EXPORT_PARQUET_PART_ROWS` and `SCANTOR_EXPORT_PARQUET_PART_FILES`,
    and the CLI commands `scantor exports links | revoke-links | download`. No new collection, index, migration,
    principal, scope, container kind, network or compose change exists.

## 14. Future extensions

| Extension | How the design accommodates it |
|---|---|
| Multi-replica orchestrator | `locks` leases, leased jobs, change-stream caches and `SCANTOR_COMPONENTS` already make loops singleton-safe; the MCP internal capabilities, editor one-time codes and SSE in-process streams need a shared store, and so do two pieces of process-local state that today require `api` and `reconciler` in one process: the in-flight store (`services/inflight.ts`, filled only by the runtime state polls the `api` component serves, read by the reconciler's stall detection, the retry-failed settle and the scale-in victim choice) and the metrics registry (the ingest, breaker and job counters live in the process that runs them, while `/api/metrics` is served by `api`). Two more live only in the `api` component and need a shared store before it has replicas: the worker metrics (`services/nodes/worker-metrics.ts`, filled by the node statuses `api` serves, read by `getNodeOverview`) and the live-interval watch (`services/nodes/live.ts`, set by the node metrics reads, read by the status handler); with two replicas an overview could miss the usage a status brought to the other one, and nodes would report at the live interval only through the replica that served the read. The editor listener and helper runner must stay on the host that holds the Docker socket and the editor sockets. |
| Separate ingestor/reconciler services | Same image with `SCANTOR_COMPONENTS=ingestor,reconciler` as a second compose service, once the in-flight store is shared (until then a reconciler without `api` sees no busy runner: it would record analyses in flight as lost and drain busy runners on scale-in) and the metrics of every process are collected (until then `/api/metrics` lacks the counters of the other process); the `groupDelete` job, a reconciler job, stops members' editors through the editor manager of the `api` component, which would then need a cross-process call. |
| STS-scoped S3 credentials and multipart uploads > 5 GiB | `bootstrap.uploads.mode` is an enum (`presigned` today); keys are already per scan prefix. |
| `ctx.memo`, `ctx.expectTotal` | `scheduling.resolved` is a keyed map; `stats.expectedTotal` exists; new connector protocol messages are versioned. |
| Multi-arch task builds (buildx), registry S3 backend | Revisions record `platform`; placement already filters on architecture; images are referenced by digest. |
| Per-process multiplexing | Protocol messages carry request ids; `ctx` is passed per call. |
| Cron / recurring scans | A future `schedules` collection creating scans via the same start flow; the word "schedule" stays reserved for the operation, "cron/recurring" for this feature. |
| Separate builder nodes | Builds already run through the stateless `scantor task build`; a builder node could run it behind the same job kind. |
| Scan priorities | Placement is a pure function; RabbitMQ quorum queues support priorities. |
| More notification channels (webhooks, email, chat) | `notificationSettings` holds one field per channel kind beside `ntfy`, triggers are one shared catalog, and the `notification` job can dispatch by channel; a webhook channel needs the SSRF guard of git imports, because its URL would come from the user. |
| Prometheus/Grafana containers | `/api/metrics` is already Prometheus text; add an opt-in compose profile. |
| Per-space node-pool allowances | `nodes.pool` and `settings.nodeSelector` exist; add an allowed-pools list to users and groups, read with the other policies of a space (`spacePolicy`), and a placement filter. |
| Additional languages | Add a connector + base image, a `languages.json` row, a scaffold, toolchain in the editor stage ([development](development.md)). |
| Workspace and editor-home quotas | Helpers already measure workspace sizes and enforce `SCANTOR_WORKSPACE_MAX_BYTES` per workspace; per-space volumes or XFS project quotas on the `<userId>` and `groups/<groupId>` directories would add hard limits. |
| Script extensions (scheduled scripts, local runs, more languages, opt-in egress) | [scripts](scripts.md) §16: runs are created by one service function, the SDK reads only two variables, languages are rows of `languages.json`, and the container's network list is one field of its spec. |
| Bundle extensions (configs chosen at creation, for example from a test run; `scantor dev bundle <dir>` without the platform; `--resume` from `run.json`; a retry heap and schedule restarts; multi-arch and DinD bundles; a bundle list and a DELETE route) | The bundle info has a version (`v`) and an allowlist schema, `run.json` keeps the template resolutions, the bundle step takes the info on stdin from any producer, and bundles are a singular sub-resource whose documents already carry ids ([runtime](runtime.md) §19, [data model](data-model.md) §12). |
| Revision retention | Task images are tagged per revision and referenced by digest; a retention job could delete manifests of revisions no scan references, and registry GC already reclaims blobs. |
| Cloudflare Access in front of the tunnel URL | Tunnel requests are recognised in one place (`server/utils/tunnel.ts`); verifying the `Cf-Access-Jwt-Assertion` header against the team's keys there would add an identity check before scantor's own authentication, without touching better-auth or the public origin. |
| Node resolver extensions (encrypted upstreams, test runs through a resolver, a resolver choice per scan, persistent daemon overrides) | The resolver's configuration is one versioned JSON document (`--config`) and its spec hash covers it, so new upstream kinds replace it blue/green; a test run would need only `HostConfig.Dns` and a listen address on `scantor-egress`; overrides are already a keyed, bounded document per node, which a persistent variant would store without an instance id ([nodes](nodes.md) §16). |
| Group roles (for example members who may read but not change, or group maintainers who manage members instead of admins) | Every access decision goes through the ownership helpers of `authz.ts` with the request's memberships (`spacesOf`); a role per member beside `memberIds` and an access level passed to `loadOwned`, `accessFilter` and `resolveTargetSpace` would add roles without touching the documents of any space. |
| Opting out of a group's notifications | Recipients of a group event are computed in one place (the notifications sink's fan-out over the current members) and filtered by each member's own settings; a list of muted groups in `notificationSettings` would filter them there. |
| Group quotas beyond the per-space caps (a storage quota, workspace cap or script-run cap set per group) | Storage, workspace and job caps are already measured per space, and a group document already carries its space's policies (`canRunPrivileged`, `maxWorkers`), read by `spacePolicy`; per-group values would be more fields read in the same place. |
| Cross-space script evaluation (one run reading the scans of several of the starter's spaces) | A run's scans are checked against its space in two helpers only (`loadScansForScriptRun` at start, `loadRunScan` on every runtime request); a run would record its spaces and check them, with the starter's current memberships, in the same two places. |
| Renaming a group | Documents reference a group only by id (`groupId`), and group names are resolved at read time; the name lives only in qualified names, editor mount paths (`/home/coder/groups/<name>`, so running editors of members would restart) and notification titles. |
| Opt-outs per scan or per space, and scheduler-side skipping | Opt-outs are master-wide; a `spaceId` on `optOuts` and a second, per-space blocklist would scope them, and the runtime could skip opted-out analysis configs before `run` from a list in the bootstrap (today the network decides, [nodes](nodes.md) §16). |
| Verified opt-out requests (a confirmation mail, a DNS TXT or `/.well-known` proof of control) | Requests already have a state machine with `pending`; a `verifiedAt` field and a verification step in the form flow would add proof without changing approvals. |
| Other prefix sources for AS numbers (BGP feeds, RPKI, a local mirror) | AS numbers are expanded through one seam (`AsnSource`, `services/opt-outs/sources.ts`) whose base URL is already a variable. |
| Export extensions (browser readers such as duckdb-wasm with CORS on `/dl`, raw BSON instead of JSON lines to the export writer, extending an export's retention, export links for JSONL and CSV exports, an option to omit platform ids from the tables) | `/dl` sets its headers in one handler and decides access in one function (`services/exports/link-access.ts`); the writer's input is one row per line behind a versioned header (`schemas/export-writer.schema.json`); `expiresAt` and the `exports/` lifecycle rule are the only clocks; links already name objects by path below `o/`, which a single-object export would reuse; the column tree is planned in one place (`internal/exporttables/plan.go`) and recorded in the export manifest (`formatVersion`). |
| Per-node resolution of opted-out domains | Domains are resolved once on the master; a node could resolve its own view and add the addresses to its table, since the daemon already holds the domain list and installs the table itself. |
