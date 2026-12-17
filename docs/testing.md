# Testing

This document defines how scantor is tested: the test layers and where each lives, how every suite is
run through `just` recipes (always in containers), the Go, orchestrator and connector unit tests, the
connector conformance harness, the scaffold matrix, and the dockerized Playwright suite that boots a fresh
master (with Traefik, self-signed TLS and a second simulated remote node) inside a privileged
Docker-in-Docker runner. It specifies the runner's phases, the Playwright projects, fixtures and helpers,
every suite (API, UI, e2e scans, MCP agent loop, the generated authorization matrix, security corpora and
chaos cases), the isolation and flake-avoidance rules, the `tests/FEATURES.md` and `tests/TESTS.md`
conventions and the CI workflow. Behaviour under test is defined by the other documents, chiefly
[architecture](architecture.md), [api](api.md) and [data model](data-model.md).

## 1. Test layers

| Layer | Location | Runs in | Needs a stack | Recipe |
|---|---|---|---|---|
| Go unit tests | `**/*_test.go` (root module) | `golang:1.27.3-trixie` container | no | `just test-go` |
| Go integration tests (`//go:build integration`) | same packages | `golang:1.27.3-trixie` + host Docker socket | Docker only | `just test-go-integration` |
| Orchestrator unit tests (vitest) | `orchestrator/test/**/*.test.ts` (paths mirror `server/`, for example `orchestrator/test/utils/labels.test.ts` for `server/utils/labels.ts`; shared code under `orchestrator/test/shared/`, UI utilities under `orchestrator/test/ui/`) | `node:26.12.1-trixie-slim` container | no | `just test-orchestrator` |
| Orchestrator integration tests (vitest, opt-in) | `orchestrator/test/services/**/*.integration.test.ts` | a root `node:26.12.1-trixie-slim` container with the Docker socket (§4.2) | throwaway MongoDB, RabbitMQ, RustFS, registry and code-server containers, started by the recipe and the harness | `just test-orchestrator-integration`; skipped by `just test-orchestrator` |
| Connector unit tests | `connectors/python/tests`, `connectors/js/test`, `connectors/go/*_test.go` | each base image's `test` stage | no | `just test-connectors [base]` |
| Conformance harness | `internal/conformance` + fixture tasks | each base image (through the task pipeline) | Docker only | `just test-conformance [language]` |
| Static checks (terminology, compose, `.env.example`, test index) and their unit tests | `tests/scripts/*.mjs`, `tests/scripts/*.test.mjs` (`node:test`) | node container (the test index: the Playwright image) | no | `just lint` (includes `just lint-compose`), `just test-index --check` |
| Dockerized Playwright suite (API, UI, e2e, MCP, authz, security, scaffold matrix, chaos) | `tests/` | privileged DinD runner (`docker-compose.tests.yml`) | fresh master + remote node inside the runner | `just test-e2e`, `just test-api`, `just test-ui` |

`just test` runs `test-unit` (Go, orchestrator, connectors, conformance) followed by `test-e2e`. Every
recipe is idempotent, creates its own containers with `--rm`, and leaves no containers, networks or
volumes behind except named caches (§3).

## 2. Repository layout of `tests/`

```
tests/
├── package.json                 @playwright/test 1.64.1 (exact), @modelcontextprotocol/client ^2.3.1,
│                                amqplib ^2.2.0, ajv ^8.20.0, yaml ^2.9.1, tar-stream ^3.2.2,
│                                typescript ~6.0.3, @types/node; eslint, prettier (exact)
├── package-lock.json
├── tsconfig.json                strict, ES2023, moduleResolution bundler, verbatimModuleSyntax;
│                                path alias #shared → ../orchestrator/shared
├── eslint.config.mjs, .prettierignore
├── playwright.config.ts
├── global-setup.ts
├── fixtures.ts                  test.extend: the only `test`/`expect` export specs import
├── helpers/                     env, limiter, unique, api-client, openapi, users, webauthn, mcp, tasks, scans,
│                                docker, amqp, keys, tar, ui, cli, fixtures-server (debug: with debug.spec.ts),
│                                scripts, security-scripts, api-bundles, bundles, tunnel, groups, opt-outs,
│                                singletons (withDisclaimer), fake-daemon, orchestrator (throwaways)
├── api/*.spec.ts                REST API behaviour per tag
├── ui/*.spec.ts                 browser tests
├── e2e/*.spec.ts                real scans, examples in every language, remote node, CLI, debug, scaffold matrix
├── mcp/*.spec.ts                MCP catalog, OAuth, API keys, agent loop, guides, docs/skills drift
├── authz/*.spec.ts              OpenAPI lint + generated cross-tenant authorization matrix
│   ├── seed.setup.ts            setup project: seeds tenants A and B (security §7), writes .auth/authz.json
│   ├── seed.teardown.ts         teardown project: deletes them
│   └── requests.ts              parameter map and request factory per operationId (bodies, query) for the matrix
├── security/*.spec.ts           corpora-driven and white-box security tests (§8.6)
├── optouts/*.spec.ts            serial project: opt-outs that add address coverage (§7.5, §8.8)
├── chaos/chaos.spec.ts          serial fault-injection cases
├── corpora/                     shared data tables (also read by Go and vitest unit tests)
│   ├── dockerfile-policy/<case>/{Dockerfile,expect.json}
│   ├── tar-slip/cases.json
│   ├── paths/cases.json         path rules for upload, write-files and file APIs
│   ├── query-injection/cases.json
│   ├── keys-vectors.json        HKDF test vectors shared by Go and TypeScript
│   └── hostile-labels/Dockerfile
├── fixtures/tasks/<name>/       test-only Python tasks (schema-zoo, netprobe, nondeterministic, big-result,
│                                crashy, no-hello, hostile-label, hostile-output, bundle-probe)
├── fixtures/scripts/<name>/     test scripts (files-report)
├── docker/
│   ├── Dockerfile               runner image (+ Dockerfile.dockerignore)
│   ├── daemon.json              inner dockerd config
│   ├── entrypoint.sh            phases (§7.4)
│   ├── playwright.sh            `playwright test` with the stack's environment (entrypoint and `just test-exec`)
│   ├── stack.tests.yml          compose override layered over docker-compose.prod.yml (fixtures server, remote
│   │                            node, stand-in Cloudflare Tunnel)
│   ├── stack.env                non-secret test settings for the inner stack
│   ├── join-remote-node.mjs     creates the remote node record and starts its daemon inside the remote node
│   ├── traefik/tls.yml          file-provider config that makes the test CA wildcard certificate Traefik's default
│   └── fixtures/                fixtures server image: Dockerfile, main.go (templatestest data sources, git
│                                smart-HTTP, control API), dns.go (fake DNS zone), ripestat.go (RIPEstat fake),
│                                build-repos.sh, repo-task/ (the repositories' task)
├── scripts/
│   ├── test-index.mjs           generates the TESTS.md index; --check mode (only inside a Linux container)
│   ├── test-index.test.mjs      node:test unit tests of test-index.mjs (`just lint`)
│   ├── file-lock.test.mjs       node:test unit tests of helpers/file-lock.ts (`just lint`, Node's type stripping)
│   ├── check-terms.mjs          terminology lint for UI strings and guides
│   ├── lint-compose.mjs         compose rules (§11), run by `just lint-compose`
│   └── lint-env.mjs             `.env.example` rules (§11)
├── FEATURES.md
└── TESTS.md
```

## 3. Running tests

| Recipe | What it does |
|---|---|
| `just test *args` | `test-unit`, then `test-e2e *args` |
| `just test-unit` | `test-go`, `test-orchestrator`, `test-connectors`, `test-conformance` |
| `just test-go *args` | `go test -race -count=1 ./... *args` in a Go container (module and build caches in volumes `scantor-dev-gomod`, `scantor-dev-gobuild`) |
| `just test-go-integration *args` | `go test -timeout 30m -tags integration ./...` (the conformance suite of every connector outlasts the default 10 minutes per package on CI) with the host Docker socket and the host network (tests publish service ports on the host's loopback); tests create containers named `scantor-test-*` with label `scantor.test=true` and remove them in `t.Cleanup`; the images they use (`scantor:dev`, the `scantor-base-*:dev` images, `rabbitmq:4.4-management`, `registry:3.1.2`) must exist locally |
| `just test-orchestrator *args` | `npm ci` (volume `scantor-dev-npm`) and `vitest run` in a Node container |
| `just test-orchestrator-integration *args` | starts throwaway MongoDB (replica set, keyFile, `--noscripting`), RabbitMQ and RustFS on a network `scantor-test-orchestrator-it`, then runs `vitest run` over the `*.integration.test.ts` files (or the given paths) as root in a `node` container with the Docker socket, the three editor stand-in volumes and `SCANTOR_TEST_INTEGRATION=true` plus the connection variables; removes every object with that prefix afterwards (§4.2) |
| `just test-connectors [base]` | builds `--target test` of `connectors/<base>/Dockerfile` (all bases by default) and runs it with `--network none` |
| `just test-conformance [language]` | runs the conformance harness for one language (default: every row of `schemas/languages.json`) |
| `just test-e2e *args` | `just init` (so `.env` has the "Tests" variables), `docker buildx bake --load test-runner` (the runner image, [development](development.md) §10), then `docker compose -f docker-compose.tests.yml run --rm --name scantor-test-runner test-runner *args` (args go to `playwright test`) and `compose down` (the project network; the cache volumes stay); refuses to start while a runner exists |
| `just test-api *args` / `just test-ui *args` | `test-e2e --project=api *args` / `--project=ui` |
| `just test-up` | starts the runner in the background with `SCANTOR_TEST_KEEP_ALIVE=true` (Playwright only lists the suite, `--list`), follows its log and returns once the fresh stack is up (`/run/scantor-test/ready`); a no-op when a ready runner exists |
| `just test-exec *args` | runs `scantor-test-playwright *args` (`playwright test` with the stack's environment, reports handed to the host user) inside the kept-alive runner, without rebuilding or restarting the stack; each run `exec-<time>-<pid>` writes its traces to `test-results/<run>/` (unless `--output` is given), its HTML report to `playwright-report/<run>/` and `results.json` to `test-results/<run>/` (`PLAYWRIGHT_HTML_OUTPUT_DIR`, `PLAYWRIGHT_JSON_OUTPUT_FILE`), because Playwright empties its output directory when a run starts and replaces both reports when it ends, so concurrent runs would delete each other's traces and reports |
| `just test-down` | `docker stop` of the runner (its trap tears the inner stack down first, up to 5 minutes), then `compose down`; the cache volumes stay |
| `just test-index [--check]` | regenerates the generated part of `tests/TESTS.md` (or fails when it is stale) |
| `just test-clean` | `test-down`, then removes the runner's node_modules volume and the inner-Docker cache volume |

Examples: `just test-e2e --project=security`, `just test-ui ui/scans.spec.ts -g "pause"`,
`just test-e2e --grep @scaffold`.

Test-only environment variables (documented with defaults in `.env.example`, section "Tests"):
`SCANTOR_TEST_WORKERS`, `SCANTOR_TEST_KEEP_ALIVE`, `SCANTOR_TEST_SKIP_BUILD`, `SCANTOR_TEST_IMAGES_DIR`,
`SCANTOR_TEST_HOST_UID`, `SCANTOR_TEST_HOST_GID`, the gates of the orchestrator integration tests
`SCANTOR_TEST_INTEGRATION`, `SCANTOR_TEST_SCANTOR_IMAGE` and `SCANTOR_TEST_SCANTOR_BINARY` (§4.2), plus the
standard `CI`. `just test-e2e` exports the host
uid/gid from `id -u`/`id -g` (the shell wins over `.env` in compose interpolation) so reports are not
root-owned.

Workflow rule (from agentor): run the suite once, save the output, then re-run only the failing files with
`just test-exec <file>` against a stack started with `just test-up` (or `SCANTOR_TEST_KEEP_ALIVE=true just
test-e2e`, which keeps the stack after the suite); do not loop the whole suite. Re-runs of the `chaos`
project pass `--no-deps`, otherwise Playwright runs every other project first, and start only while no other
run uses the kept-alive stack: its cases stop, restart, pause and partition shared services (the orchestrator,
RabbitMQ, MongoDB, `remote-1`), which breaks concurrent tests. A full `just test-e2e` orders this through the
project dependencies (§7.5).

## 4. Unit tests

### 4.1 Go

- Table-driven tests next to the code (`_test.go`, same package). Test data in `testdata/` or in the
  shared `tests/corpora/` tables (read by relative path, for example `../../tests/corpora/dockerfile-policy`).
- Must-have unit suites:

| Package | Covers |
|---|---|
| `internal/taskpipe` | the bundle step against the fake Docker engine (`bundle_test.go`: local image or pull by digest, platform checks, ONBUILD, temporary tags removed also on failure and interrupt, a context of only `scantor/{scantor,bundle.json,Dockerfile}`, the `BundleResult`) and `RewriteSaveNames` over legacy and OCI `docker save` archives (`savetar_test.go`); script builds (`script_test.go`: pack → static → build, the missing-manifest messages, `--expect-name`); Dockerfile policy over the whole `tests/corpora/dockerfile-policy` corpus (including the D5 `scripts/` cases); forbidden `LABEL` keys (the managed key set of `schemas/managed-labels.json`); deterministic pack (same tree → same `packSha256`, `.dockerignore` semantics, hard excludes); structured errors `{phase, file, line, message}` |
| `internal/container` | `ManagedLabels` against `schemas/managed-labels.json` (every kind, including `network`, `scriptRun` and the helper label `scantor.op`); hardening profile |
| `internal/workspace` | extract/write-files path rules over `tests/corpora/tar-slip` and `tests/corpora/paths`; caps; snapshot never dereferences symlinks; script folders (`script_test.go`: the `.scripts/<name>` mapping, `extract --kind script`, the script scaffold); spaces (`volumes_test.go`: exactly one of `--user` and `--group`, `init --group` and `purge --group` touch only `groups/<id>` of the workspaces volume, a user purge never reaches `groups/`, the editor-home `groups` mountpoint of `init --user`); the folder move between two spaces (`move_test.go`, Linux only: tasks and scripts in both directions, an idempotent retry, an existing target refused even when empty, a folder in neither space, the target workspace cap without staging, a symlinked `.scripts`, folder or target `.scripts` refused with a third space untouched, unreadable content moved without being read) |
| `internal/templates/<name>` | every case of `schemas/templates/<name>.fixtures.json`; determinism (same resolved config → same stream and tail hash); estimate |
| `internal/runtime` | retry classification and backoff (jitter uniform in [delay/2, delay]), clock-offset-corrected delivery times, resume skip/verify (hash mismatch → "schedule() is not deterministic"), size limits, process-slot resizing; with a scripted fake connector and fake AMQP: outcome classification, recycling, termination of the process group, credit accounting ([protocol](protocol.md) §12) |
| `internal/api` | transport policy table (plaintext only to loopback, RFC 1918, CGNAT `100.64.0.0/10` and ULA `fc00::/7`, after resolving the host), `SCANTOR_CA_CERT` trust; groups and spaces (`user_groups_test.go`: method, escaped path, query and body of every group, member, move and credential call, a qualified name `team-a/echo` sent as one segment `team-a%2Fecho`, the space selectors of lists and the three-state `group` of `startScan`, the space fields of every representation, also through the round trip of `testdata/examples.json`, and the hint on a non-scantor 400 or 404 for a `%2F` path) |
| `internal/redact` | redaction of headers, token shapes (including `ssr_`) and URLs ([security](security.md) MC-10) |
| `internal/bundle` | `Parse` of `testdata/bundle.json` and every rejection (unknown keys at each level, names that do not match, oversize), `Marshal` round trips, the image and file names |
| `internal/runtime/local` | streaming runs (`stream_test.go`: results before the schedule ends, `limit` 0 and `limit + 1`, `processes + 1` for a custom schedule, schedule failure, uncapped retry delay, three spawn failures → `startFailed`, `Stop` → `outputFailed`, `FileOwner`) besides the collected runs of dev runs and test runs |
| `internal/runtime/bundlerun` | bundle mode with the scripted fake connector: the run directory (`run.json`, `results.jsonl`, `files/`, masking, `--log-tails`), `-o json` events, files at upload fields, invalid configs and settings writing nothing, interrupt, a missing mount, `--describe` (human and JSON, recommended limits), the settings bounds, the PID 1 check and `--help` |
| `internal/runtime/script` | `runtime script` with a fake command: process group, signal forwarding, the 50 s kill, exit codes (128 + signal), the missing `SCANTOR_SCRIPT_CMD`, the heartbeat |
| `internal/exporttables` | the export writer ([data model](data-model.md) §4.14.1–§4.14.2): a table test per mapping rule R0–R14 and for "no schema", pointers, key order, determinism and the work bound of `Plan`; the golden column trees of `testdata/plan/` (`-update` rewrites them; the schemas of `tasks/files`, `tasks/origins`, `tasks/power`, `schema-zoo` and a login-monitor-like result); conformance and the overflow columns (exact raw text, null versus absent); envelope columns and files rows, listed and unlisted; invalid rows with their line numbers (exit 2); a round trip through parquet-go's reader (field order, LIST, MAP, JSON, UTC timestamps, NULLs, `seq` statistics, page index, sorting columns, bloom filters, the footer key-values); where statistics are kept (none in page headers, no bounds of JSON, free text and map keys) and the file size of large values; the pointer bound and the report bound of `Plan`; linear memory of `ParseSchema` and `Plan`; row groups by rows and input bytes, files row groups split exactly at the bound; `files: null`; an empty part; byte-identical output for the same header; `ReadFiles`; the result against `schemas/export-writer.schema.json`; `paths.go` against `tests/corpora/export-paths.json`; fuzz targets for `Plan` and the row conversion (`go test -fuzz`, seed corpora run with the unit tests) and a write benchmark |
| `internal/protocol` | codec round trips against `schemas/protocol/*.json` |
| `internal/manifest`, `internal/languages` | strict manifest schema (fallback defaults of [data model](data-model.md) §4.5.1); script manifest rules S1–S6 (`script_test.go`, the schema's `default` annotations equal the Go fallbacks); languages table loading with the optional `script` object |
| `internal/keys` | HKDF derivations against the shared vectors in `tests/corpora/keys-vectors.json`, read by relative path (the orchestrator's vitest suite checks the same file) |
| root package (`embed.go`) | non-empty embedded scaffold for every language in `languages.json` (guards the `go.mod.tmpl` rule) |
| `internal/cli` | output formats (`-o json`), exit codes 0/1/2/3, `localhost` → `host.docker.internal` rewrite when containerized; every command group against an `httptest` fake orchestrator (request shapes, waits, downloads), including `scripts` (`run --follow`, Ctrl-C detach, `--cancel-on-interrupt`, `scantor push` of a script folder) and the hidden `script build` and `workspace --script`; groups and spaces (`groups_test.go`, `spaces_test.go`: the `groups` and `credentials` commands, `--group`/`--personal` on creates and the `move` commands, the list filters `--group`/`--user`/`--mine`, qualified names in every task, script and revision argument (the fake records the escaped path), group folders below `SCANTOR_GROUP_WORKSPACES` inside the editor, the uploaded task or script addressed by id afterwards, `scripts run` with a folder or a `<group>/<name>` reference, bundle file names); the hidden `workspace` helper commands including `move` (`workspace_test.go`); parquet exports (`api_results_test.go`: `export --format parquet` and its refusals, `exports links` and `revoke-links`; `exports_download_test.go`: a fake API with `/dl` redirecting to a fake file storage with byte ranges and parts written by `exporttables.WritePart`, the full download, a re-run that downloads nothing, `--verify`, Range resume, a sha256 mismatch exiting 3 without a final file, the one-time 410 renewal and the abort after it, redirects pinned to the files origin, `--parts`, `--parallel` and the directory guard, the link never printed; `exports_write_test.go`: the hidden `exports write-parquet` end to end over inherited fds, its events and exit codes 0, 2 and 3, and `TestExportsWriteParquetPanic`: a recovered panic exits 3) |
| `internal/node` | assignment validation ([nodes](nodes.md) §6.10), the container spec per DinD mode, reconcile and worker recognition ([security](security.md) LBL-5), the per-pull credential (MC-8), image GC, the netpol helper with a fake command runner (`egressDeny` backend detection, nft/legacy; the exact opt-out ruleset with merged ranges and empty sets; input validation that refuses hostile interface names and unmasked or wrong-family prefixes without running `nft`; `keep`, `remove`, `noNft`, `nftFailed`, `bridgeNotFound` only for a missing primary bridge), the opt-out state of the daemon (`optout_test.go`: the known state across a restart, descriptor handling with a missing key, null and a same `sha256`, the fetch loop with stale `applied` reports, the report table of [nodes](nodes.md) §9.4 row by row, backoff after a failed pass, exempt addresses including the `# ExtServers:` line, the strict create wait), and the daemon against a fake Docker engine and an `httptest` fake orchestrator; the node resolver manager (create, adopt and replace order, a failed replacement keeps the old resolver, backoff, `disabled` with and without workers, the unauthorized purge, a kept resolver restarted with backoff in mode `disabled`, foreign and misnamed resolvers, no image, an invalid configuration (`createFailed`, no container), the resolver container spec and the probe and netpol helper specs field by field (the `local` log driver, `UsernsMode` under userns-remap, the netpol helper's stdin attach), spec hash determinism, every environment server trusted, the worker DNS choice with its settle window and gateway check, probe cadence, the two-failure rule and probe infrastructure errors that keep `ready`, health from the newest parsed health check whatever its exit code; the fake engine has IPAM gateways, health logs and `ContainerRestart`) and daemon overrides (apply, reject, the allow-list, unknown keys, override servers in private, special-purpose or deny-listed ranges, the sources of the daemon configuration, the bounded report); the node metrics (`metrics_test.go`: the host sample and its window, the interval in use, worker usage from consecutive stats samples with counter resets and missing values, bounded concurrency and timeouts of the stats calls, a status that never waits for a hung stats call, the bounded `workerMetrics`) and the metrics helper's manager (`metrics_helper_test.go`: create with the spec field by field, adopt or replace by spec hash, restart after an exit with backoff, removal at shutdown, in the unauthorized purge and while disabled, `noImage`, `createFailed`, `stale`, `unreadable`, another node's helper and a misnamed container untouched, the events that wake it) |
| `internal/hostmetrics` | fixture `/proc` trees (`testdata/proc`): `/proc/stat`, `/proc/meminfo` (also without `MemAvailable`) and `/proc/loadavg` read section by section, the CPU shares between two readings (a total that went back starts a new window), `/proc/net/dev` with excluded and invalid interface names, default routes of `/proc/net/route`, at most 16 interfaces, rates and their reset on a counter decrease, totals over the default-route interfaces; the helper's `Serve`, state file, `Healthcheck` and `ParseSample` refusals |
| `internal/resolver` | with `resolvertest` (an in-process authoritative fake on real loopback UDP and TCP sockets, never `net.Pipe`) and the dialer's address-rewriting hook: strict configuration, router precedence (local names and domains, the probe name, `invalid.`, `onion.`, only exact `localhost.`, opted-out domains on a label boundary), the blocked reply (NXDOMAIN, one OPT with EDE 15 only for EDNS queries, kept after truncation, never cached) and the answer check of CNAME and DNAME targets and owners (also mixed case, never for a local route), `--opt-out-domains` chunking and the spec hash, request checks, ACL, EDNS, BADVERS, truncation and TCP, client TCP connections (ACL at accept, the total and per-client caps, idle and per-connection limits, the accept backoff), cache TTL rules, the bound and the 16 KiB limit, the heap of hostile record shapes within the counted bytes, failure caching only for remote causes, name-level NXDOMAIN, flights, slot deadlines and the per-client caps (one client cannot hold the waiting cap), the server guard (glue `169.254.169.254`, `10.0.0.1`, `127.0.0.53` never dialled; exceptions per route; trusted and host servers), the query budget (NXNS-style delegations end after 64 queries; a dial without file descriptors is a local failure), the self-checks skipping the rate limits, capture (the UDP wrapper stays a `PacketConn`; spoofed IDs ignored; the trimming of iterative replies, so hostile delegations keep zdns' cache small), verbatim recursive answers with the NXDOMAIN SOA and one wire query per NXDOMAIN, the zdns cache purge and its size, the iterative chain (CNAME across zones, DNAME, loops, failed targets, out-of-bailiwick records ignored), local names without host nameservers, the parsing of resolv.conf and `/proc/net`, the recovered fatal log call, the log-level mapping (no line per query at `info`), the upstream and IPv6 checks, the drain, the state file and the healthcheck; on Linux also the reuseport steering (a replacement takes no query before its upstream check, a departing resolver steers away, a blue/green hand-over loses no query) |

- Integration tests (`//go:build integration`) need Docker and name what they create with the test flag
  `-name-prefix` (default `scantor-test-`):
  - `internal/container`: runtime injection (`CopyToContainer`), managed labels overriding the labels of a
    hostile image the test builds, the worker hardening profile, and extraction of the linux runtime
    binary from a local scantor image;
  - `internal/taskpipe`: `task build` of `tasks/echo` on the Python base image (real BuildKit build and
    check, describe and local run), its bundle (`TestIntegrationBundle`: loaded into the daemon under
    `localhost/scantor/<task>:<n>` only, temporary tags gone; `TestIntegrationBundlePull`: the revision image
    pulled by digest after its local tag was removed), `script build` of a script folder (`TestIntegrationBuildScript`), inherited forbidden labels (LBL-3), ONBUILD images (BLD-7), the build
    timeout and image size cap, and the push gate against `registry:3.1.2`; the base image comes from
    `-base-image-prefix`/`-base-image-tag`, and `-runtime=auto|real|stub` selects the injected runtime;
  - `internal/conformance`: the conformance suite of every language, the examples described and run in
    local mode, local-mode outcomes (files, retries, timeouts, crash, limit, total timeout) and check
    mode (`-image-prefix`/`-image-tag` select the base images);
  - `internal/runtime/worker`: the runtime in the test process (not in a task container) against a
    throwaway `rabbitmq:4.4-management`, with the fake connector: results, delayed retries, consumer cancel, the
    `ACCESS_REFUSED` kill switch, and scheduler backpressure with real nacks;
  - `internal/node`: the worker lifecycle on the real engine (labels, HostConfig, live resize, crash
    backoff, log upload, adoption, recreation, removal; needs the containerd image store, otherwise it
    skips), the netpol helper's egress chain and opt-out table applied inside a scratch network namespace with a
    dummy bridge, never on the host firewall (`nft list table inet scantor_optout`, the removal, `bridgeNotFound`
    only for the primary, `keep` leaving the table, 100 000 elements within a fraction of the helper timeout, a FIN
    probe without a conntrack entry rejected and counted; the image installs `nftables`), the `# ExtServers:` format
    of the CI Docker, and a real node resolver container that binds the gateway of a `scantor-test-*` network,
    passes the probe, parses its health output and is replaced blue/green under a continuous query loop with no
    failed lookup, and the real metrics helper (`metrics_integration_test.go`), which turns healthy with its hardened
    spec, gives the daemon the traffic of the host network namespace and is removed when the daemon stops.

  Tests skip with a reason when the images they need are not present locally.

### 4.2 Orchestrator (vitest)

Pure server, shared and UI-utility logic (UI behaviour is covered by Playwright; `test/ui/` covers only
pure `app/utils` code such as the status tables, JSON pointers and schema-subset detection;
`test/setup.ts` silences the loggers): query allowlist over
`tests/corpora/query-injection/cases.json`; placement (a pure function: filters, stable spread, scheduler
preference); `scanActions` and state-transition tables; masking of `writeOnly` paths (`*` wildcards);
pagination cursors; env parsing (durations, byte sizes, booleans, lists; invalid security-relevant values
abort); the startup guard's full truth table ([security](security.md) CFG-2); HKDF vectors; error envelope
mapping; CSV formula escaping; log redaction; `managedLabels()` against `schemas/managed-labels.json` (the
file Go reads too); the ingestor's document builder; the editor proxy (a fake upstream on a unix socket
receives no cookie or authorization header) and the editor container spec; the pipeline driver's build
timeout and image-size cap with a fake `scantor task build` subprocess; the git URL pre-check (private
hosts are rejected unless allowed, which the test stack does allow); the CIMD metadata fetch path with an
injected fetcher (the real SSRF-hardened fetcher refuses the test stack's private addresses); scripts
([scripts](scripts.md)): the script-run token and the peer check (`test/utils/script-run-tokens.test.ts`,
`script-network.test.ts`, `test/middleware/script-runtime-auth.test.ts`: `X-Forwarded-For` is ignored outside
dev), the script services (`test/services/scripts/`: upload conflicts, delete cascade), the run lifecycle
(`test/services/script-runs/`: start checks, container spec, log writer with chunks, cursor, rate limit and
retention, cleanup, and the `scriptRun` job against a fake Docker daemon including adoption, detach and
cancel), the script runtime API (`test/services/script-runtime/`: bootstrap, NDJSON stream with checkpoints and
error lines, throttled progress and checkpoints, outputs), `presignInternalGet` byte-identical to the SDK
presigner (`test/utils/s3.test.ts`), the runner's `refundAttemptOnStop`, and the run pages' pure helpers
(`test/ui/script-runs.test.ts`); bundles ([tasks](tasks.md) §9.11): the bundle info against
`schemas/bundle.schema.json` and the allowlist (`test/services/bundles/info.test.ts`), the create rules
(`service.test.ts`), the `bundle` job with its verdicts, hooks and cleanup (`job.test.ts`), the representation
(`mappers.test.ts`), the pipeline driver with a fake `scantor task bundle` writing to fd 3
(`test/services/pipeline/task-bundle.test.ts`, `fake-task-bundle.mjs`, including an output that rejects and kills
the child), the task-delete and GC cascades, and the modal's pure helpers (`test/ui/bundles.test.ts`); parquet exports
and export links ([data model](data-model.md) §4.14, [api](api.md) §9): the `parquet` job with a fake export writer
(`test/services/exports/parquet-job.test.ts`, `fake-export-writer.mjs`: part bounds, the empty part 0, the snapshot
reused after the revision is deleted, resume, `writeId` names, the `$size`-guarded commit and a refused commit that
continues after a foreign part, the snapshot under a key of its own per write, deferral without a writer slot and the
slot handed to a waiter after a part, the feed budget, the frozen manifest inputs, cancel, the writer's verdicts (exit 2
without a result retried), `exportTooLarge`, the exact bytes and order of the lists, index lists and
`SHA256SUMS`, the `complete` rules), rows and the listing rule (`parquet-rows.test.ts`), the export manifest against
its schema with the shared `$defs` of both schema files (`manifest.test.ts`), the cap, the prefix key, the summary and
the deletes (`service.test.ts`, `test/services/jobs/user-purge.test.ts`), the shrinking seq windows
(`rows.test.ts`), the `/dl` handler over HTTP with the real middlewares (`link-route.test.ts`: every status and
header, no database read before the MACs, the decision cache and its hooks, the failure limiter, the access log
levels, the exact commands), link tokens and file seals against the shared vectors (`test/utils/export-links.test.ts`),
`presignFast` byte-identical to the SDK presigner for GET and HEAD, the path grammar against
`tests/corpora/export-paths.json` (`test/shared/export-paths.test.ts`), the writer outputs on fd 3 and fd 4
(`test/services/pipeline/task-build.test.ts`), the fair writer slots (`writer-slots.test.ts`: handoff, FIFO order,
expiry, wake), the export job's concurrency and `onFailed` (`job.test.ts`), and the UI's pure helpers
(`test/ui/exports.test.ts`, `test/ui/exports-follow.test.ts`); the Cloudflare
Tunnel ([auth](auth.md) §4.5, [security](security.md) TUN-1…TUN-8): the classifier's truth table (peer × `Host`,
the refused prefixes with `/api/nodes` not among them, `test/utils/tunnel.test.ts`), the 421 of `00.request` for
both kinds of mismatch with its rate-limited warning, the 404 of `01.tunnel` and the origin on the event context
(`test/middleware/tunnel.test.ts`), credential lookups and the CSRF check on the request origin's better-auth
instance (`test/middleware/tunnel-auth.test.ts`) and the passkey guard's session on it
(`test/middleware/passkey-guard.test.ts`), discovery, the `/mcp` challenge, token audiences, the `invalid_target`
refusal, the trusted origins, better-auth's origin check, the passkey relying parties, one resource row per origin
and the boot-time links of older OAuth clients with the real better-auth instances of both origins on an in-memory
database (`test/services/mcp/origins.test.ts`), better-auth's own `invalid_target` redirect without a tunnel
(`test/services/mcp/single-origin.test.ts`), the cookies of an http public URL next to the https tunnel URL
(`test/utils/auth-cookies.test.ts`), the copy of the tunnel notices and the gating of every presigned download
control, with the download links dialog of a parquet export not gated and its "Download export manifest" gated
(`test/ui/tunnel.test.ts`), the instance info's retry and download check (`test/ui/instance.test.ts`), and
tunnel
cases in the `config`, `startup-guard`, `trusted-proxy`, `client-ip`, `auth-policy`, `auth-indexes`,
`credential-lookup`, `instance-info`, `security-headers` and `wait` tests of `test/utils/`, in
`test/middleware/script-runtime-auth.test.ts` (404 before the peer check's 403) and in `test/ui/navigation.test.ts`;
the node resolver and daemon overrides ([nodes](nodes.md) §6.11, §6.12): the lenient sub-reports of status and hello
(an invalid `daemonConfig` or `info.resolver` is stored as null, never a 400; a report at the daemon's caps is
stored), the merge patch and its 409 reasons (`invalidState` after three lost races), a hello of a new instance
clearing the overrides, statuses storing the daemon configuration only for the current instance, `updateNode` and
`revokeNodeToken` without `daemonConfig`, the assignments' `daemonOverrides`, the node events (`node.resolverReady`
after a recovery through `starting` or a new instance, each change recorded once by overlapping reports) and
resolver gauges, the endpoint-hosts helper, the MCP tool catalogue, the bounds of `schemas/daemon-overrides.json`
against the zod schemas (`test/shared/daemon-overrides.test.ts`), and the DNS servers of overrides, whose
always-refused ranges must equal those of `internal/resolver/dialer.go` (`test/shared/dns-servers.test.ts`); the UI
tests cover the resolver card's "unknown" rows and the overrides buttons' blockers; node metrics, the orchestrator's
side ([nodes](nodes.md) §7.2): the lenient `metrics` and `workerMetrics` of a status and their bounds
(`test/services/nodes/schemas.test.ts`, `reports.test.ts`), the stored sample, one history document per new sample,
retention 0 and the live `nextStatusMs` (`reports-flow.test.ts`, `metrics-history.test.ts`), the averaging per time
step (`metrics-history.test.ts`, with the `aggregate` of `test/helpers/fake-collection.ts`), the worker metrics store
(`worker-metrics.test.ts`), the overview assembly (`overview.test.ts`), the master's compose services
(`master-services.test.ts`), the `nodeMetrics` indexes (`test/utils/mongo.test.ts`) and the gauges
(`test/services/metrics/collect.test.ts`); groups and spaces
([auth](auth.md) §9, [data model](data-model.md) §2): memberships read fresh for every request and credential kind,
503 when the read fails (`test/middleware/auth-groups.test.ts`), the filter shapes of the ownership helpers, qualified
names and the same-space references (`test/utils/authz.test.ts`), `spacePolicy` (`test/utils/spaces.test.ts`),
migration 2 and the space indexes (`test/utils/mongo.test.ts`), the schemas of group references, space selectors and
qualified names (`test/shared/group-schemas.test.ts`, `test/shared/slug.test.ts`), group administration with the
membership limits under racing writes, `groupInUse` and the `groupDelete` job (`test/services/groups/`), the moves
with their cascades, rollbacks and the GC's recovery of interrupted moves (`move.test.ts` of `tasks`, `scripts` and
`scans`, `tasks/follow.test.ts`, `tasks/gc-moves.test.ts`, and the upload and credential moves in
`uploads/uploads.test.ts` and `credentials/credentials.test.ts`), the per-space worker caps with `groupMaxWorkers`
(`placement/place.test.ts`), storage quota (`runtime/storage-quota.test.ts`), job concurrency (`jobs/runner.test.ts`)
and usage counts (`users/usage.test.ts`), references bound to a space (`scans/start-space.test.ts`,
`test-runs/uploads.test.ts`, `catalog/estimate-uploads.test.ts`, `revisions/resolve.test.ts`), the privileged
decision of builds (`revisions/build-policy.test.ts`), the space locks and actor slots of workspace helpers
(`helpers/space-locks.test.ts`, `helpers/user-slots.test.ts`), the editor's group mounts, its stop when a mounted group
is lost and `restartRequired` (`editor/manager.test.ts`, `reaper.test.ts`, `open.test.ts`), the notification fan-out
to the current members (`notifications/delivery.test.ts`), purges that keep group resources (`jobs/user-purge.test.ts`
and the purge cases of the area tests), and the dashboard's pure group helpers (`test/ui/groups.test.ts`); the
disclaimer page and opt-outs ([security](security.md) §6.26, §6.27): the target parser with every refusal and
canonical form, the client networks and RFC 5952 output, the placeholders and the request schemas
(`test/shared/{opt-out-targets,ip,disclaimer,opt-out-schemas}.test.ts`), the configuration rules of
`SCANTOR_DISCLAIMER_URL` by host name and the relaxed tunnel profile rule (`test/utils/config.test.ts`), the TTL index
of opt-out requests (created, `collMod` on a changed retention, dropped at 0, `test/utils/mongo.test.ts`), the
renderer with its page cache and sentinels, the form, the listener on an ephemeral port with every refusal and limit,
the settings (`test/services/disclaimer/`), the sandbox peers (`TrustedProxies.isUntrustedPeer`,
`test/utils/trusted-proxy.test.ts`), the listen, close and client-error plumbing of the editor and disclaimer
listeners (`test/utils/http-listener.test.ts`), the one HTML escaper (`test/utils/html.test.ts`), `FailureLimiter`
with its key cap and least-recently-seen eviction (`test/utils/failure-limiter.test.ts`), the 421 of the disclaimer
host on the dashboard listener (also written with a trailing dot) and the tunnel truth table with only a disclaimer
URL, without refreshing lookups (`test/middleware/tunnel.test.ts`, `test/utils/tunnel.test.ts`), prefix arithmetic,
the compile (the `sha256` of the example list, caps by exclusion, the master addresses subtracted, `nextRevisions`),
the refresh with its never-shrink rules, the preview budget, RIPEstat parsing and the DNS seam with injected
fetchers and resolvers, the admin services (approve with its crash-safe order and a lost race that keeps the opt-outs,
the coverage confirmation, the caps, master hosts, the bulk delete, `optOutRequestState` and `optOuts` with one read
per page, the export and the import with its merge, issue cap, concurrent insert and one recorded change), `submitOptOutRequest` with its limits under concurrent submissions and the throttled event, the check, the
gates (online, a current report, none from before the orchestrator's start) and the loop (`test/services/opt-outs/`),
the shared coverage helpers (`test/shared/opt-out-targets.test.ts`), the placement filter order
(`test/services/placement/place.test.ts`), the test-run gate (`test/services/test-runs/opt-out-gate.test.ts`: defer,
fail after 120 s, the second check's wait without a rebuild), the node reports and their transition events
(`test/services/nodes/`), the trigger, the metrics and the MCP catalogue with its untrusted paths and destructive
hints, and the admin pages' pure helpers (`test/ui/opt-outs.test.ts`).

Integration tests are `*.integration.test.ts` files next to the unit tests. They skip themselves unless
their gate holds, so `just test-orchestrator` (no Docker socket, non-root) runs only unit tests. `just
test-orchestrator-integration` satisfies every gate at once: one root container named
`scantor-test-orchestrator-it` on its own network, with the Docker socket, the editor stand-in volumes, the
connection variables of throwaway services, and `SCANTOR_TEST_SCANTOR_IMAGE=scantor:dev` with
`SCANTOR_TEST_SCANTOR_BINARY` naming that image's static binary (the recipe bakes `scantor` and copies the
binary into a volume mounted read-only). The recipe passes a fixed environment, so values in `.env` never
reach the tests; the variables matter only when vitest runs outside it:

| Harness | Tests | Gate and setup |
|---|---|---|
| connection variables | `scans/broker.integration.test.ts` (topology, broker-enforced permissions, lifecycle, retry-failed backpressure, stall detection, delete job, user purge), `ingestor/ingestor.integration.test.ts` (ingestor flow and identity, dead letters, isolation mode, queries on real MongoDB) | `SCANTOR_TEST_INTEGRATION=true` plus the usual `SCANTOR_MONGO_*`, `SCANTOR_AMQP_INTERNAL_URL`, `SCANTOR_RABBITMQ_*` and `SCANTOR_S3_*` variables pointing at throwaway MongoDB (replica set, `--noscripting`), RabbitMQ 4.4 and RustFS; each run creates and removes its own database, vhost or bucket |
| containerised (`test/services/nodes/integration.ts`) | `nodes/node-api.integration.test.ts`, `runtime/runtime-api.integration.test.ts`, `registry/registry.integration.test.ts` | Linux, inside a container on a user-defined network with the Docker socket mounted (for example `node:26.12.1-trixie-slim` with Linux `node_modules` in a volume; the exact command is in the harness header). Containers are named after the runner container and never pulled: `mongo:9.0.4`, `rustfs/rustfs:1.0.3`, `registry:3.1.2` must exist locally (the recipe pulls missing images first). The registry runs in the Docker host's network namespace with a loopback forwarder for the token realm, because Docker Desktop sends non-loopback realm requests through its HTTP proxy |
| real code-server | `editor/code-server.integration.test.ts` (hardened editor container, safe socket connect, `/_auth` handoff, HTTP and WebSocket relay, symlinked sockets refused, stop; a group workspace mounted below the root-owned `/home/coder/groups` and the multi-root workspace file) | as root in a container with the Docker socket and three throwaway volumes at `/run/scantor/editor-sockets`, `/volumes/editor-home` and `/volumes/workspaces`; `codercom/code-server:4.141.0` present locally, never pulled (command in the file header) |
| scantor image or binary | `helpers/helpers.integration.test.ts` (workspace helper operations with the production container profile, including a script folder, a group workspace, its purge, and a task and a script moved between a personal and a group workspace), `pipeline/task-build.integration.test.ts` (a draft `scantor task build`) | `SCANTOR_TEST_SCANTOR_IMAGE=<prefix>scantor:<tag>` (a prefix ends in `/`; the recipe uses `scantor:dev`), plus `SCANTOR_TEST_SCANTOR_BINARY` (a scantor binary for the platform the tests run on; the recipe copies the image's) for the build test; they create and remove their own volumes, networks and images (the build test builds a stand-in base image when `<prefix>scantor-base-python:<tag>` is missing) |

### 4.3 Connectors

Each `connectors/<base>/Dockerfile` has a `test` stage = the base image + pinned dev tools + the
connector's tests. `just test-connectors` builds and runs it with `--network none`:

| Base | Runner | Also runs |
|---|---|---|
| `python` | `pytest -q` (pytest ≥ 9.1, pytest-asyncio ≥ 1.4) | `ruff check`, `ruff format --check`, `basedpyright` over the connector and its typing tests |
| `js` | `node --test` (Node 26 native TS type stripping of `src/*.ts` through the export condition `scantor-source`) | `tsc --noEmit` (TypeScript ~6.0.3) over the connector and the checked-JS typing tests |
| `go` | `go test -race ./...` (pre-seeded `GOMODCACHE`, `GOFLAGS=-mod=mod`) | `go vet` |

The `python` and `js` test stages also copy the language's example tasks, scaffold and authoring guide
from the repository: they describe and run every example and rendered scaffold entry with the installed
connector against a schema-validating fake runtime, and check that the guide's
`<!-- scantor:include <path> -->` blocks equal the included files.

The `python` test stage also runs the script SDK's suites (`tests/test_script*.py`) against a loopback fake
script runtime API and fake S3 (`script_fake.py`, so they work with `--network none`): streams with resume,
`ctx.map` with `processes=2`, multipart outputs and `.partial`, reporting, the entry, the `files-report` fixture,
the scripts guide's `<!-- scantor:excerpt -->` blocks, and the rendered script scaffold (lint, type check, run);
`scaffolds/python-script` and `tests/fixtures/scripts` are copied into that stage for it.

Typing tests are small task files that must type-check (and `// @ts-expect-error` / `# pyright: ignore`
negative cases that must fail), proving the typed definition APIs of [tasks](tasks.md).

## 5. Conformance harness

One Go harness (`internal/conformance`) verifies every connector against the connector protocol
([protocol](protocol.md)) with the same cases. It is exposed as the hidden command
`scantor conformance --language <language>`:

```
for each fixture task in internal/conformance/testdata/<language>/<fixture>/   (real task folders)
  scantor task build (no push) against the language's base image (reference rule of architecture §4.2)
  for each case that uses the fixture:
    create container (--network none, worker hardening), CopyToContainer the scantor binary,
    run `scantor conformance exec --case <case> --fixture <fixture> --entry <entry> --language <language>`
      inside: it spawns SCANTOR_CONNECTOR_CMD and drives fd 3/4
    compare the NDJSON transcript with the case's expectations
```

Fixtures, case ids (H1–P4) and expectations are specified in [protocol](protocol.md) §12; the case groups
below map onto them. Groups (each language provides the same set): `hello` (version negotiation N and N−1), `describe`
(schemas equal to the expected JSON, `writeOnly`, `x-scantor` annotations, input vs output mode, unknown
keys rejected), `echo` (run), `throws` (taskError, `Fatal`, `Retry` with delay in wire milliseconds),
`files` (`ctx.files.put` with bytes and path, nested and array FileRefs), `schedule-stream` (generator,
credit-based flow control), `template-proxy` (every template in `schemas/templates/` returns the canonical
schemas and streams the fixture output), `invalid-config` (validation error), `crash` (process exit),
`logs` (stdout/stderr never corrupt fd 4), `shutdown`. `just test-conformance` runs it for every row of
`schemas/languages.json` through the CLI image with the host Docker socket; CI uses the same recipe.

## 6. Scaffold matrix

For every language in `schemas/languages.json` × every template in `schemas/templates/` plus `custom`:

```
scantor init --language <l> --template <t> --name m-<l>-<t> <dir>   → files written, publishable as-is
scantor validate <dir>                                               → exit 0 (static, build, describe, check)
scantor dev run <dir> --limit 2 [--scan-config <json>] -o json       → exit 0, ≥ 1 succeeded analysis
```

- Runs as `e2e/scaffold-matrix.spec.ts` (tag `@scaffold`) inside the DinD runner, calling the CLI from the
  `scantor:dev` image through the shim pattern (no bind mounts for builds). One test per combination; the
  matrix is derived from the two files at runtime, so new languages and templates are covered without
  editing the spec.
- Data-source templates point at the fixtures server through `SCANTOR_TRANCO_URL`, `SCANTOR_CRUX_URL`
  and `SCANTOR_CRUX_CACHE_URL` in the CLI container's environment (local mode honours them; see §14 decision 4). Scan configs passed
  with `--scan-config`: `list` `{"items": ["a", "b", "c"]}` (local mode supports no uploads), `range`
  `{"end": 4}`, `repeat` `{"times": 2}`; `single`, `cidr` (TEST-NET-1 `/29`), `tranco` and `crux` use
  their defaults ([templates](templates.md) §9).
- The same spec asserts that each scaffold contains `.devcontainer/devcontainer.json`,
  `.vscode/{launch,tasks,settings}.json`, `.dockerignore`, `.gitignore`, `AGENTS.md` and a manifest that
  validates against `schemas/task-manifest.schema.json`.

## 7. Dockerized Playwright suite

### 7.1 Compose file

```yaml
name: scantor-tests

services:
  test-runner:
    image: scantor-test-runner:dev
    init: true
    # Healthy while the test stack is up (the entrypoint touches the ready file once it is, and removes it at teardown);
    # the start period covers image loads and the stack boot.
    healthcheck:
      test: ["CMD", "test", "-f", "/run/scantor-test/ready"]
      interval: 10s
      timeout: 5s
      retries: 3
      start_period: 30m
      start_interval: 5s
    privileged: true
    container_name: scantor-test-runner
    shm_size: 2gb
    stop_grace_period: 5m
    volumes:
      - test-runner-docker:/var/lib/docker
      - test-runner-node-modules:/work/tests/node_modules
      - ./:/src:ro
      - ./tests:/work/tests
      - ./orchestrator/shared:/work/orchestrator/shared:ro
    environment:
      - SCANTOR_TEST_WORKERS=${SCANTOR_TEST_WORKERS}
      - SCANTOR_TEST_KEEP_ALIVE=${SCANTOR_TEST_KEEP_ALIVE}
      - SCANTOR_TEST_SKIP_BUILD=${SCANTOR_TEST_SKIP_BUILD}
      - SCANTOR_TEST_IMAGES_DIR=${SCANTOR_TEST_IMAGES_DIR}
      - SCANTOR_TEST_HOST_UID=${SCANTOR_TEST_HOST_UID}
      - SCANTOR_TEST_HOST_GID=${SCANTOR_TEST_HOST_GID}
      - CI=${CI}

volumes:
  test-runner-docker:
    name: scantor-test-runner-docker
  test-runner-node-modules:
    name: scantor-test-runner-node-modules
```

- This file is the definition of `docker-compose.tests.yml` ([deployment](deployment.md) §6.3 defers to
  it). Like every compose file it has no defaults ([deployment](deployment.md) §2): values come from
  `.env`, which `just init` completes from the "Tests" section of `.env.example` (`CI` included); a value
  exported in the shell wins over `.env` (GitHub Actions sets `CI=true`).
- The service has no `build:`. The runner image is the bake target `test-runner`
  ([development](development.md) §10), which `just test-e2e` builds before `compose run`, so every image is
  defined only in `docker-bake.hcl` (§14 decision 8).
- No ports: the runner is fully isolated and can run next to a developer's `just up` stack.
- `/var/lib/docker` is a named volume (overlay2 needs a real filesystem; it doubles as the image and
  BuildKit cache across runs). `node_modules` lives in its own volume, never the host's; `npm ci` empties the
  mount point instead of removing it.
- `orchestrator/shared` is mounted next to `tests/`, so the `#shared` alias resolves at run time too: specs
  may import the enum and error-code lists of `#shared/utils/*`, not only types.
- `init: true` (tini as PID 1) forwards `docker stop` and Ctrl+C to the entrypoint, whose trap needs up to
  `stop_grace_period` to tear the inner stack down.
- The healthcheck reads the ready file that `just test-up` and `just test-exec` wait for (§7.4), so
  `docker ps` shows the runner `healthy` exactly while its stack serves tests; like every compose service it
  must have one (`lint-compose`, §11).

### 7.2 Runner image (`tests/docker/Dockerfile`)

`FROM mcr.microsoft.com/playwright:v1.64.1-noble` (the tag must equal the exact `@playwright/test`
version) plus Docker Engine 29.9.2 with the buildx and compose plugins from Docker's apt repository
(pinned), `dnsmasq`, `iptables`, `openssl`, `libnss3-tools`, `jq`, `curl`, `git`, `uidmap`, `wget` and `aria2`
(the clients of the parquet export commands, RES-026), and the
`scantor` CLI built from the checkout in a `golang:1.27.3-trixie` stage (empty image prefix, so it refers
to the locally built images). Its build context is the repository root (as for every bake target),
filtered by `tests/docker/Dockerfile.dockerignore`, so the `COPY` paths are `tests/docker/daemon.json`,
`tests/docker/entrypoint.sh` (as `/usr/local/bin/scantor-test-entrypoint`), `tests/docker/playwright.sh`
(as `/usr/local/bin/scantor-test-playwright`), `tests/docker/stack.tests.yml`, `tests/docker/stack.env`,
`tests/docker/traefik/` and `tests/docker/join-remote-node.mjs` (the last four into `/opt/scantor-test/`).
`ENTRYPOINT ["/usr/local/bin/scantor-test-entrypoint"]`, `WORKDIR /work/tests`.

`daemon.json`: `{"storage-driver": "overlay2", "bip": "172.17.0.1/16", "default-address-pools": [{"base":
"10.10.0.0/16", "size": 24}], "dns": ["172.17.0.1"], "log-driver": "json-file", "log-opts": {"max-size":
"10m", "max-file": "3"}}`. The address pool keeps the inner networks clear of the subnet the runner itself
is attached to (the outer Docker allocates from 172.17–31 and 192.168).

### 7.3 Inner stack

```
 test-runner container (privileged, own netns, no published ports)
 ├── dnsmasq  127.0.0.1 + 172.17.0.1   *.scantor.localhost → 172.17.0.1 ; rest → outer Docker DNS
 ├── dockerd  (bip 172.17.0.1/16, pools 10.10.0.0/16, dns 172.17.0.1, data on scantor-test-runner-docker)
 │    └── compose project "scantor" = docker-compose.prod.yml + docker-compose.ports.yml + tests/docker/stack.tests.yml (profile traefik)
 │         traefik :443/:80 published on 0.0.0.0 of the runner ─┐  default cert = test CA wildcard
 │         orchestrator · mongo · rabbitmq · rustfs · registry · mongo-express · node (built-in, pool shared)
 │         (the built-in node's resolver: host network = the runner's namespace, on the scantor-sandbox gateway :53,
 │          upstream 172.17.0.1 = dnsmasq)
 │         fixtures   (tranco/crux/crux-cache/ntfy on :8089 as fixtures.scantor.localhost; git behind Traefik as git.scantor.localhost;
 │                    fake DNS zone on :53, published as 1053 on the runner: 172.17.0.1:1053)
 │         tunnel     stand-in Cloudflare Tunnel: traefik:v3.7, alias cloudflared on scantor-tunnel, :8443 on 0.0.0.0,
 │                    https://tunnel.scantor.localhost:8443 → http://orchestrator:3000 (Host kept, X-Forwarded-For appended),
 │                    https://disclaimer.scantor.localhost:8443 → http://orchestrator:3002 (the disclaimer page)
 │         remote-node  docker:29.9-dind on its own network scantor-remote (own dockerd: bip 10.20.0.1/24,
 │                      pools 10.21.0.0/16, dns 172.17.0.1, trusts the test CA)       ┐ simulated remote node
 │              └── scantor-node  scantor:dev `scantor node`, started with createNode's   ┘ "remote-1", pool "remote"
 │                                join command (+ SCANTOR_CA_CERT and the stack's DNS settings); workers and its
 │                                node resolver (on the scantor-workers gateway inside the DinD) next to it
 │              workers on the remote dockerd reach the master only via https://*.scantor.localhost
 └── playwright (Node 24 from the image) → https://scantor.localhost (Chromium resolves *.localhost to 127.0.0.1)
```

- Hostnames: `SCANTOR_DOMAIN=scantor.localhost`; dashboard `https://scantor.localhost`, editor
  `https://editor.scantor.localhost`, S3 `https://s3.scantor.localhost`, registry
  `registry.scantor.localhost`, AMQPS through Traefik HostSNI ([deployment](deployment.md)). Every
  `*.scantor.localhost` name resolves to `172.17.0.1` (the runner's docker0 address) for the runner's
  processes and for every inner container, because the inner dockerd and its embedded DNS forward to
  dnsmasq on that address; Traefik publishes `443`/`80` on `0.0.0.0` of the runner
  (`SCANTOR_TRAEFIK_BIND_ADDRESS=0.0.0.0`), so the same URL works from the browser, from Node, from master
  workers and from workers inside the remote node's own dockerd. Workers reach dnsmasq through their node
  resolver: `stack.env` sets `SCANTOR_NODE_DNS_UPSTREAMS=172.17.0.1` (dnsmasq), and the master's hosts and the
  fixtures host are endpoint hosts ([architecture](architecture.md) §8), which every resolver sends to its host
  nameservers, dnsmasq again. The inner dockerd itself resolves the
  registry token realm (`SCANTOR_PUBLIC_URL`) the same way, which exercises the hairpin requirement of
  [deployment](deployment.md) §15 for every push and pull. Every other host port keeps the shipped
  loopback `SCANTOR_BIND_ADDRESS`/`SCANTOR_ADMIN_BIND_ADDRESS` ([security](security.md) CFG-3, BLD-11): the
  inner dockerd still pushes to and pulls from the registry over loopback, and every other client goes
  through Traefik.
- TLS: the entrypoint creates a throwaway CA and a wildcard certificate for `scantor.localhost` and
  `*.scantor.localhost` in `/run/scantor-test/traefik/dynamic/`, next to `tls.yml` (copied from
  `tests/docker/traefik/tls.yml`, a `tls.stores.default.defaultCertificate` entry). The production
  compose file mounts `./traefik/dynamic` at `/etc/traefik/dynamic` for Traefik's file provider
  (`--providers.file.directory=/etc/traefik/dynamic`, empty in production, [deployment](deployment.md));
  the stack's project directory (below) makes that mount resolve to the test directory, so Traefik serves
  the test certificate as its default without any override. The CA is trusted by the runner's system store
  (`update-ca-certificates`, used by curl and the inner dockerd for registry and realm requests), by Node
  (`NODE_EXTRA_CA_CERTS`), by Chromium (imported into the NSS database with `certutil`), by the remote
  node's dockerd, and by nodes and workers through `SCANTOR_CA_CERT`. No TLS verification is disabled
  anywhere; `ignoreHTTPSErrors` is off.
- The inner stack is the real `docker-compose.prod.yml` with the direct ports of `docker-compose.ports.yml` (the
  suite reads RabbitMQ's management API through its loopback port) and `SCANTOR_IMAGE_PREFIX=` (empty, honoured by
  its `${SCANTOR_IMAGE_PREFIX-ghcr.io/lonetis/}` references) and `SCANTOR_IMAGE_TAG=dev` (both from
  `stack.env`, below), started with `--pull never` after the absent third-party images were pulled
  (§7.4 phase 8), so the production compose file is tested. Its project directory is
  `/run/scantor-test` (`--project-directory`), so the compose file's relative paths (`env_file: .env`,
  `./traefik/dynamic`) resolve to the generated test files and never to the developer's `/src/.env`.
  `stack.tests.yml` only adds the fixtures server, the remote node and the stand-in Cloudflare Tunnel (below) and
  uses no relative paths (the remote node mounts the CA, the tunnel the wildcard certificate from their absolute
  runner paths). `stack.env` holds non-secret settings chosen for
  speed and determinism; every key must exist in `.env.example` (the entrypoint and `lint-env.mjs` check it):

| Setting | Test value | Why |
|---|---|---|
| `COMPOSE_PROFILES` | `traefik` | the production Traefik mode (also seen by the startup guard) |
| `SCANTOR_IMAGE_PREFIX` | empty | locally built images: honoured by the compose file's `${SCANTOR_IMAGE_PREFIX-…}` references and by the orchestrator's image references ([architecture](architecture.md) §4.2) |
| `SCANTOR_IMAGE_TAG` | `dev` | the `:dev` images built or loaded in phase 6 |
| `SCANTOR_DOMAIN` and the URL set of [deployment](deployment.md) §7.7 | `scantor.localhost`; `SCANTOR_PUBLIC_URL` / `SCANTOR_EDITOR_URL` = `https://scantor.localhost` / `https://editor.scantor.localhost`, S3 `https://s3.scantor.localhost`, AMQP `amqps://amqp.scantor.localhost:443`, registry `registry.scantor.localhost`, RustFS console `https://rustfs.scantor.localhost`; `SCANTOR_TRAEFIK_CERT_RESOLVER` empty | one HTTPS origin (passkeys need it), the public endpoint profile for the remote node |
| `SCANTOR_TRUST_PROXY` | `true` | as in production behind Traefik |
| `SCANTOR_TRAEFIK_BIND_ADDRESS` | `0.0.0.0` | Traefik reachable at 127.0.0.1 and the docker0 address inside the runner (`SCANTOR_BIND_ADDRESS` keeps its loopback value) |
| `SCANTOR_TUNNEL_URL` | `https://tunnel.scantor.localhost:8443` | the stand-in Cloudflare Tunnel (below) is a second origin; `COMPOSE_PROFILES` keeps only `traefik`, so the real `cloudflared` never starts and the orchestrator logs its boot warning about the missing profile; `SCANTOR_CLOUDFLARE_TUNNEL_TOKEN` stays empty |
| `SCANTOR_ADMIN_EMAIL` | `admin@scantor.test` (password random, generated by the entrypoint) | headless first admin |
| `SCANTOR_TRANCO_URL` / `SCANTOR_CRUX_URL` / `SCANTOR_CRUX_CACHE_URL` | `http://fixtures.scantor.localhost:8089/tranco` / `…/crux` / `…/crux-cache` | no internet data sources |
| `SCANTOR_GIT_ALLOW_PRIVATE` | `true` | git import from the fixtures server |
| `SCANTOR_NTFY_URL` | `http://fixtures.scantor.localhost:8089/ntfy` | push notifications reach the fixtures server's ntfy fake, never ntfy.sh |
| `SCANTOR_REGISTRY_DATA` / `SCANTOR_WORKSPACES_DATA` | `/var/lib/scantor-test-data/registry` / `…/workspaces` | both data-location mechanisms run in the suite ([deployment](deployment.md) §5.1): a bind mount for a compose service and a bound volume of the orchestrator; every other service keeps its volume. The entrypoint creates these runner directories after writing `.env` and removes them with the stack; throwaway orchestrators (§8.6) keep plain volumes on their private Docker |
| `SCANTOR_AUTH_RATE_LIMIT_SCALE` | `10000` | the whole suite signs in from one IP, and better-auth's per-IP limiter is a fixed window that resets only after a quiet minute, so under continuous sign-ins any finite budget eventually answers 429; `security/rate-limits.spec.ts` checks the real limits on a throwaway orchestrator (scale 1) |
| `SCANTOR_NODE_OFFLINE_AFTER` | `20s` | partition chaos case finishes quickly |
| `SCANTOR_SCAN_QUEUE_MAX_READY` | `500` | every scan exercises scheduler backpressure |
| `SCANTOR_SCAN_CONFIRM_THRESHOLD` | `1000` | confirmation flow testable with small scans |
| `SCANTOR_BREAKER_MIN_ATTEMPTS` | `20` | breaker trips within a small scan |
| `SCANTOR_SCAN_STALL_AFTER` | `30s` | stall detection testable |
| `SCANTOR_USER_STORAGE_QUOTA_BYTES` | `512MiB` | the storage quota is testable with one large file (at most `SCANTOR_MAX_FILE_BYTES`); every space has the whole quota (each tenant's personal space and each group), and no other spec stores more than a few KiB of files |
| `SCANTOR_BUILTIN_NODE_MAX_WORKERS` | `16` | parallel e2e scans fit on the built-in node (the prod compose file maps it onto the daemon's `SCANTOR_NODE_MAX_WORKERS`, [deployment](deployment.md) §4.2) |
| `SCANTOR_EDITOR_IDLE_TIMEOUT` | `3m` | idle stop testable |
| `SCANTOR_NODE_MIN_FREE_DISK` | `1GiB` | placement keeps working on a small CI disk or a nearly full laptop |
| `SCANTOR_SCRIPT_RUN_CONCURRENCY` | `6` | room for the script runs of the suite's parallel workers on the master |
| `SCANTOR_SCRIPT_RUN_TIMEOUT` | `10m` | a run a failed test leaves behind ends soon, and the caps on `timeoutMs` are testable |
| `SCANTOR_SCRIPT_RUN_MAX_LOG_BYTES` | `2MiB` | the smallest log cap: the head-and-tail retention is testable with a small run |
| `SCANTOR_SCRIPT_RUN_MAX_OUTPUTS` | `10` | the output limit is testable with a few outputs |
| `SCANTOR_NODE_DNS_UPSTREAMS` | `172.17.0.1` | node resolvers forward to the runner's dnsmasq, so `*.scantor.localhost` and the examples' names (`siteN.example`, the `reverse-dns` PTRs) resolve as before; the nested stack has no IPv6, and the suite must not depend on public resolvers. `172.17.0.1` is a private address the resolver's guard refuses unless configured in the environment, which makes it a trusted server ([nodes](nodes.md) §6.11.6) |
| `SCANTOR_NODE_DNS_MAX_LOOKUPS` | `100` | dnsmasq forwards at most 150 queries at once (`dns-forward-max`), so the resolvers never overrun it |
| `SCANTOR_DISCLAIMER_URL` | `https://disclaimer.scantor.localhost` | the disclaimer page through Traefik (`disclaimer.<domain>`) and, at `:8443`, through the stand-in tunnel; its host name is none of the other hosts of the stack |
| `SCANTOR_OPT_OUT_DNS_SERVERS` | `172.17.0.1:1053` | the opt-out refresh resolves opted-out domains through the fixtures server's DNS zone (`optout.scantor.test` → `198.51.100.77`, §7.9), never public DNS |
| `SCANTOR_OPT_OUT_ASN_URL` | `http://fixtures.scantor.localhost:8089/ripestat` | AS numbers expand through the fixtures server's RIPEstat fake (§7.9) |
| `SCANTOR_OPT_OUT_SUBMISSION_LIMIT` | `1000` | the whole suite submits opt-out requests from one client address, so the hourly limit of the opt-out form would make it flaky; `security/disclaimer.spec.ts` checks the real limit on a throwaway orchestrator |
| `SCANTOR_EXPORT_PARQUET_PART_ROWS` / `SCANTOR_EXPORT_PARQUET_PART_FILES` | `5` / `8` | parquet exports of small fixture scans have several parts, so part alignment, resume and the per-part download lists are exercised |
| `SCANTOR_EXPORT_PARQUET_MAX_PER_SCAN` | `50` | the specs export the same shared scans many times; the per-scan cap is a vitest case |
| `SCANTOR_EXPORT_PARQUET_WRITERS` | `4` | every part needs a writer slot, and exports take turns part by part (a job without one defers itself until a released slot wakes it): with the tiny parts and one writer, the parallel specs' parquet exports would wait for each other past their waits |

- The stand-in Cloudflare Tunnel is the service `tunnel` of `stack.tests.yml` (container `scantor-tunnel-stand-in`):
  the stack's own `traefik:v3.7` image (no extra pull) with the network alias `cloudflared` on `scantor-tunnel`, the
  network the real cloudflared shares with the orchestrator only, which the orchestrator resolves as the tunnel's
  peer exactly like the compose service of production ([auth](auth.md) §4.5).
  A file provider whose routes are inline `configs:` content (never a file in `traefik/dynamic`, which the stack's
  Traefik loads) routes every request on its entrypoint `:443`, published as `8443` on `0.0.0.0` of the runner, to
  `http://orchestrator:3000` with its `Host` kept, like the tunnel's published application route; the wildcard
  certificate of the test CA (mounted read-only from `/run/scantor-test/traefik/dynamic/`) is its default
  certificate, so `https://tunnel.scantor.localhost:8443` resolves (dnsmasq, Chromium's `*.localhost`) and verifies
  like every other test host. `forwardedHeaders.insecure=true` keeps a client's `X-Forwarded-For` and appends the peer
  it saw, as Cloudflare's edge does, and a read timeout of 10 minutes keeps the 90 s waits of tunnel requests alive
  (Traefik's default is 60 s). It forwards any `Host`, so a test can send another host from the tunnel's peer; the
  stack's Traefik ignores it (no `traefik.enable` label) and has no route for the tunnel host. A second router
  (`disclaimer`, priority 100) sends `Host(disclaimer.scantor.localhost)` to `http://orchestrator:3002`, like the
  optional second route of a real tunnel ([deployment](deployment.md) §10.3). It differs from
  Cloudflare in what the suite does not need: no `Cf-*` headers, no 125 s read timeout or 100 MB limit, and the
  tunnel URL has a port. Peers that are not the tunnel are the runner on the dashboard listener, throwaway containers
  on `scantor-sandbox` and `scantor-scripts` (with the alias `cloudflared` only in the chaos project, §8.7), and the
  stand-in itself towards throwaway orchestrators that joined `scantor-tunnel` (`docker exec scantor-tunnel-stand-in
  wget …`, helpers/tunnel.ts).
- The remote node is a single `docker:29.9-dind` container on its own network `scantor-remote`: the node
  daemon runs **inside** it, started by `join-remote-node.mjs` with the exact `dockerRun` command of
  `createNode` plus `-e SCANTOR_CA_CERT` and the stack's `SCANTOR_NODE_DNS_UPSTREAMS` and
  `SCANTOR_NODE_DNS_MAX_LOOKUPS` (as `-e`; the throwaway DinD daemons of the security and e2e specs get the same, so
  no test node silently uses public resolvers). A daemon outside the DinD with `DOCKER_HOST` pointing at it would
  fail its self-inspection ([nodes](nodes.md) §2), which disables the netpol helper. The DinD's own dockerd
  uses `--dns 172.17.0.1` (containers of a DinD on a user-defined network cannot use the embedded DNS) and
  address ranges that cannot collide with the runner's, appends the test CA to its system bundle (the
  token realm) and to `/etc/docker/certs.d/<registry host>/ca.crt`, and keeps everything in the volume
  `scantor-remote-node-docker`, which `compose down -v` removes. Partition tests disconnect the container
  from `scantor-remote`.

### 7.4 Entrypoint phases (`tests/docker/entrypoint.sh`)

`#!/usr/bin/env bash`, `set -euo pipefail`, helpers `log`/`err`. The cleanup function runs from a
`trap … EXIT` installed **first** (INT and TERM exit with 130/143 and so run it), so Ctrl+C, `docker stop`,
failures and normal exits all tear down. Playwright and the keep-alive wait run in the background with
`wait`, so a signal reaches the trap at once.

| Phase | Action | Failure handling |
|---|---|---|
| 0. trap | `trap cleanup EXIT`; `cleanup` = phase 9 | – |
| 1. cgroup v2 nesting | move processes into `/sys/fs/cgroup/init`, enable all controllers in `cgroup.subtree_control` (official dind trick, retried) | warn and continue |
| 1a. IPv6 on new interfaces | `net.ipv6.conf.default.disable_ipv6=1` (only when the kernel has IPv6): the bridges and veths the inner dockerd adds to the runner's network namespace get no link-local addresses, whose appearance Chromium reports as `net::ERR_NETWORK_CHANGED` (§9); `lo` and `eth0` keep their settings, inner containers have network namespaces of their own | warn and continue |
| 2. DNS | save upstream nameservers to `/etc/resolv.conf.upstream`; dnsmasq with `listen-address=127.0.0.1,172.17.0.1`, `bind-dynamic`, `address=/scantor.localhost/172.17.0.1`, `resolv-file=/etc/resolv.conf.upstream` (never together with `no-resolv`), `filter-AAAA`, `no-poll`; point `/etc/resolv.conf` at 127.0.0.1; verify `getent hosts scantor.localhost` and an upstream name | exit 1 |
| 3. CA and certificates | create the throwaway CA (P-256, 30 days) and the wildcard certificate in `/run/scantor-test/ca/` and `/run/scantor-test/traefik/dynamic/` (with `tls.yml`); install trust: system store (`update-ca-certificates`), NSS (`certutil`, Chromium), Node (`NODE_EXTRA_CA_CERTS`). Before dockerd, because Go loads the system roots once per process and the inner dockerd needs the CA for the registry token realm | exit 1 |
| 4. dockerd | remove stale pid/socket files; start `dockerd` with `daemon.json`; wait ≤ 30 s for `docker info` | exit 1 with the dockerd log tail |
| 5. stale state | run the stack removal of phase 9 once (an aborted run's stack would otherwise restart from the cache volume with `restart: unless-stopped`); never `docker network prune`/`volume prune` (breaks BuildKit) | log and continue |
| 6. images | `SCANTOR_TEST_IMAGES_DIR` set → `docker load` every `*.tar`; `SCANTOR_TEST_SKIP_BUILD=true` → use the images in the cache volume; otherwise `docker buildx bake --load test` from `/src` (`IMAGE_PREFIX=`, `IMAGE_TAG=dev`, `VERSION=dev`, `COMMIT` from git), retried 4× (cold pulls in DinD hit TLS timeouts). Then every tag of `bake --print test` must exist | exit 1 |
| 7. the stack's `.env` | write `/run/scantor-test/.env`: `/src/.env.example`, overridden by `stack.env` (so compose interpolation and the orchestrator's `env_file` see the empty `SCANTOR_IMAGE_PREFIX` and `SCANTOR_IMAGE_TAG=dev`, never the shipped GHCR values), with every other `-insecure-dev` value replaced by 48 random hex characters (the `just init` merge of [deployment](deployment.md) §8.3), a random `SCANTOR_ADMIN_PASSWORD` and the CA PEM as `SCANTOR_CA_CERT` (double-quoted, `\n`-escaped); a `stack.env` key missing from `.env.example` fails | exit 1 |
| 8. stack | pull every image that `compose config --images` names and that is absent locally, with `docker pull` retried 4× like the build; after phase 6 only the pinned third-party images (including the remote node's `docker:29.9-dind`) can be absent (once per cache volume locally, on every CI run). Then `docker compose -p scantor --project-directory /run/scantor-test -f /src/docker-compose.prod.yml -f /src/docker-compose.ports.yml -f /opt/scantor-test/stack.tests.yml up -d --pull never` (profiles from `COMPOSE_PROFILES` in the project `.env`) | exit 1 |
| 8a. wait | poll `https://scantor.localhost/api/health` until `status: ok` and every component `ok` (≤ 300 s) | dump `compose ps` and `compose logs --tail 200`, exit 1 |
| 8b. remote node | `node join-remote-node.mjs`: sign in as the seeded admin (one sign-in), `createNode {name: "remote-1", pool: "remote", labels: {zone: "remote"}}`, `docker save scantor:dev \| docker exec -i scantor-remote-node docker load`, run the `dockerRun` of the response inside the remote node with `-e SCANTOR_CA_CERT` and the `SCANTOR_NODE_DNS_*` settings of `stack.env`, wait ≤ 120 s until the node is `online`, write `{id, name, pool, labels, token}` to `/run/scantor-test/remote-node.json` (0600) | the node daemon's log tail, exit 1 |
| 8c. playwright | `npm ci` into the node_modules volume when `package-lock.json` changed (stamp `node_modules/.scantor-package-lock.json`); remove `tests/.auth`; write `SCANTOR_PUBLIC_URL`, `SCANTOR_EDITOR_URL`, `SCANTOR_TUNNEL_URL`, `SCANTOR_ADMIN_EMAIL`, `SCANTOR_ADMIN_PASSWORD`, `SCANTOR_SECRET`, `SCANTOR_AUTH_RATE_LIMIT_SCALE`, `NODE_EXTRA_CA_CERTS`, `SCANTOR_TEST_WORKERS`, the host uid/gid and `CI` to `/etc/profile.d/scantor-test.sh`; run `scantor-test-playwright "$@"` (`tests/docker/playwright.sh`: sources that file, runs `npx playwright test` in `/work/tests`, hands `playwright-report/`, `test-results/` and `.auth/` to `SCANTOR_TEST_HOST_UID:GID`); keep its exit code | a non-zero exit code: write `compose ps -a`, every service's log, the remote node daemon's log and the inner dockerd's log (with timestamps, gzipped) to `test-results/stack-logs/`, since phase 9 removes the stack and the broker or reconciler failures behind many test failures show only there |
| 8d. keep alive | `SCANTOR_TEST_KEEP_ALIVE=true` → touch `/run/scantor-test/ready`, print how to use `just test-exec` and `just test-down`, and block until interrupted | – |
| 9. cleanup | `compose down -v --remove-orphans` (same project flags as phase 8, when the `.env` exists); remove every container with label `scantor.managed=true`, `scantor.test=true` or `com.docker.compose.project=scantor` (workers, helpers, editors, test-run and build containers, test-created orchestrators); remove app-created networks (`scantor-egress`, label `scantor.kind=network`) and the project's networks; remove the project's volumes and the boot-created volumes `scantor-workspaces` and `scantor-editor-home`; remove task and draft images (`*/tasks/*`) and images labelled `scantor.test=true`; keep platform images and build cache; stop dockerd cleanly (the cache volume stays consistent); hand the reports to the host user; exit with the Playwright exit code (or the failing phase's) | best effort, logs every failure |

### 7.5 Playwright configuration

```ts
export default defineConfig({
  testDir: '.',
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: env.ci,
  retries: env.ci ? 1 : 0,
  failOnFlakyTests: env.ci,                    // a retry gives a second trace, but flakiness still fails CI
  workers: env.testWorkers,                    // SCANTOR_TEST_WORKERS; helpers/env.ts fails when it is unset
  globalSetup: './global-setup.ts',
  reporter: [['list'], ['html', { open: 'never' }], ['json', { outputFile: 'test-results/results.json' }]],
  use: {
    baseURL: env.publicUrl,
    extraHTTPHeaders: { Origin: env.publicUrl },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // on CI only the retry is recorded: encoding a 1080p video of every test starves a CI runner (§12)
    video: { mode: env.ci ? 'on-first-retry' : 'retain-on-failure', size: { width: 1920, height: 1080 } },
  },
  projects: [
    { name: 'api', testMatch: 'api/**/*.spec.ts' },
    { name: 'authz-setup', testMatch: 'authz/seed.setup.ts', teardown: 'authz-teardown' },
    { name: 'authz-teardown', testMatch: 'authz/seed.teardown.ts' },
    { name: 'authz', testMatch: 'authz/**/*.spec.ts', dependencies: ['authz-setup'] },
    { name: 'security', testMatch: 'security/**/*.spec.ts' },
    { name: 'mcp', testMatch: 'mcp/**/*.spec.ts', timeout: 300_000 },
    { name: 'e2e', testMatch: 'e2e/**/*.spec.ts', timeout: 600_000 },
    { name: 'ui', testMatch: 'ui/**/*.spec.ts',             // the browser sends its own Origin: a forced one
      use: { ...devices['Desktop Chrome'], viewport: { width: 1920, height: 1080 }, extraHTTPHeaders: {} } },
    { name: 'optouts', testMatch: 'optouts/**/*.spec.ts', timeout: 600_000, fullyParallel: false,
      dependencies: ['api', 'authz', 'security', 'mcp', 'e2e', 'ui'] },
    { name: 'chaos', testMatch: 'chaos/**/*.spec.ts', timeout: 900_000, fullyParallel: false,
      dependencies: ['api', 'authz', 'security', 'mcp', 'e2e', 'ui', 'optouts'] },
  ],
})
```

`chaos` starts only after every other project has finished, and its single spec file is serial, so
fault injection never disturbs other tests. `optouts` holds every spec that opts out an address (an ip, a cidr, an
AS number or a domain with address blocking that resolves): each such opt-out advances the blocklist's
`requiredRevision` and briefly stops placement on every node in strict mode, so these specs run serially after the
parallel projects (§9). The `ui` project drops the `Origin` header the other projects
send: Playwright would add it to every browser request, including the editor's WebSocket upgrade, whose
origin check would then fail. The `authz` seed runs once as a setup project, so the matrix's
generated tests can run in parallel on every worker.

### 7.6 Global setup

Fails loudly (every error is thrown; nothing is swallowed):

1. Read the environment (`helpers/env.ts` is the only place reading `process.env` in tests) and check
   `helpers/keys.ts` against `corpora/keys-vectors.json`.
2. Poll `GET /api/health` (≤ 120 s) until `status: ok`, then the same through the stand-in Cloudflare Tunnel
   (`SCANTOR_TUNNEL_URL`, ≤ 60 s, §7.3): the orchestrator resolves `cloudflared` again after a tunnel request from
   an unknown peer at most every 5 s, so a stand-in that started after its last lookup gets 421 for a few seconds.
3. Remove stale limiter lock files (`.auth/limiter/`, §9); the timestamp logs stay, so back-to-back `just
   test-exec` runs share the sign-in budget. Sign in as `SCANTOR_ADMIN_EMAIL`/`SCANTOR_ADMIN_PASSWORD`
   through `POST /api/auth/sign-in/email` with an API request context (one limiter slot); save
   `.auth/admin.json` (storage state). Browser pages reuse storage states (same origin, cookie only), so no
   UI login happens in setup.
4. Fetch `/api/docs/openapi.json` and save it to `.auth/openapi.json` (used by the generic client and the
   authz matrix).
5. Verify the built-in node (`builtin`) and `remote-1` are `online` (`listNodes`), and wait until both report
   `info.resolver.state` `ready`: workers created before that would keep Docker's DNS for their whole life
   ([nodes](nodes.md) §6.11.5), and every spec that asserts the resolver path relies on it.
6. Publish the stack's one disclaimer page (`updateDisclaimer`: enabled, Markdown, content with `{{optOutForm}}`), so
   the page, its form and the disclaimer URL of task code exist for every spec; no spec on the shared stack
   unpublishes it or removes the placeholder (§9).

### 7.7 Fixtures (`fixtures.ts`)

Specs import `test` and `expect` only from `fixtures.ts`. Worker-scoped fixtures are created once per
Playwright worker; test-scoped ones per test and torn down even when the test fails. Teardown errors fail
the test (404 counts as success).

| Fixture | Scope | Provides | Teardown |
|---|---|---|---|
| `env` | worker | URLs, admin credentials, secret, paths | – |
| `openapi` | worker | parsed OpenAPI document, operation index by `operationId` | – |
| `adminApi` | worker | `ApiClient` as the seeded admin (session from global setup) | dispose |
| `role` | option | `'user'` (default) or `'admin'` for `page`/`api`/`mcp` | – |
| `pageUser`, `mcpScopes` | option | `page` as the tenant (default) or as `freshUser` (`'fresh'`); the scopes `mcp` requests (default `offline_access scantor:read scantor:write`) | – |
| `user` | worker | the worker's **tenant** (`Tenant`: `id`, `email`, `name`, `password`, `role`, `storageState`, `apiKey`): a user created by admin (`createUser`, unique email `w<workerIndex>-<unique>@scantor.test`, random password), signed in once through the limiter (storage state `.auth/user-<workerIndex>-<pid>.json`: concurrent `just test-exec` runs share worker indexes), plus one `default` API key created with that session | `deleteUser` (202, `userPurge` job) at worker teardown |
| `api` | test | `ApiClient` with the tenant's session (admin's when `role: 'admin'`) | dispose |
| `apiKeyApi` | test | `ApiClient` with the tenant's API key (`Authorization: Bearer sk_scantor_…`) | dispose |
| `otherUser`, `otherApi` | worker (lazy) | a second tenant for cross-user checks | `deleteUser` |
| `freshUser`, `freshApi` | test (lazy) | a dedicated user and session for tests that change account-level state: password, passkeys, sessions, API key or OAuth app revocation, ban, role and limits, the editor | `deleteUser` |
| `anonApi` | test | `ApiClient` without credentials | dispose |
| `page` | test | browser page with the tenant's storage state (admin's when `role: 'admin'`, `freshUser`'s with option `pageUser: 'fresh'`) | Playwright |
| `oauthClient` | worker (lazy) | the worker's OAuth client, registered once through dynamic client registration and the limiter | – |
| `mcp` | test (lazy) | `McpConnection` (`client`, `provider`, `accessToken`) through the real OAuth flow as the tenant (admin with `role: 'admin'`), with `oauthClient` (`helpers/mcp.ts`); option `mcpScopes` | close |
| `mcpKey` | test (lazy) | MCP client authenticated with the tenant's API key ([mcp](mcp.md) §3.7) | close |
| `webauthn` | test (lazy) | CDP virtual authenticator on `page` (`ctap2`, resident key, user verification) | remove authenticator |
| `docker` | worker | inner-Docker helper (`helpers/docker.ts`): `inspect`, `exec`, `kill`, `restart`, `pause`/`unpause`, `networkDisconnect/Connect`, `logs`, `containersByLabel`, `remote` (`docker` in the remote node), `mongosh` (read-only as `scantor_query`, or root), `mongoCount`, `rabbitmqQueues` | – |
| `tasks` | test | `tasks.upload(dir, {name?, expectState?})` (packs a folder with a unique manifest name, `uploadTask?wait=120`, waits for the build, expects `ready` unless `expectState`), `tasks.fixture(name)`, `tasks.example(dir)`, `tasks.track(name)` for tasks created another way (CLI, MCP, git import) | `deleteTask` for every task it created or tracks (retrying `taskInUse` while a scan is still being deleted) |
| `scripts` | test | `scripts.upload(dir \| files, {name?})` (uploads a script folder under a unique manifest name), `scripts.fixture(name)` (`tests/fixtures/scripts/<name>`), `scripts.create({name?, description?})` (from the scaffold), `scripts.track(script)` for scripts created another way (CLI, MCP, UI) | `deleteScript` and its job for every script it created or tracks (the job cancels the script's runs) |
| `scans` | test | `scans.start(body)` (small settings unless the body sets them), `scans.wait(id, {state, timeoutMs})`, `scans.counts(id)`, `scans.track(id)` | `cancelScan` when not terminal, then `deleteScan` and its job, for every scan it started or tracks (depends on `tasks`, so it runs before the `tasks` teardown) |

Tenants are per worker because better-auth limits sign-ins per client IP and the whole suite shares one
IP (§9). Unique names (`unique()`) keep tests of the same tenant apart; the `tasks` and `scans` fixtures
delete what they created, and `deleteUser` at worker teardown removes everything else of the tenant's personal
space (scans, tasks, revisions, files, keys, [data model](data-model.md) §5). Resources in a group space outlive
the purge of the member who created them, so a test that creates a group also removes it with its resources
(`helpers/groups.ts`, §9). Task names that a test cannot
choose (git imports of the fixture repositories, `git-*`) repeat within a worker: such tests use
`freshUser` or wait for the deletion of the previous task.

### 7.8 Helpers

| Helper | Contract |
|---|---|
| `helpers/env.ts` | `env` (`TestEnv`: `publicUrl`, `editorUrl`, `domain`, `mcpUrl`, `tunnelUrl` and `tunnelMcpUrl` (the stand-in Cloudflare Tunnel, §7.3), `admin`, `secret`, `testWorkers`, `authRateLimitScale`, `ci`, `caCertFile`, `paths` of the tests, the repository (`/src` in the runner), the stack files (`/run/scantor-test`), `.auth/`); `workerIndex()`; `childEnv(extra, {inherit})` for child processes. The only module reading `process.env`; a missing variable throws |
| `helpers/file-lock.ts` | the one cross-process lock of the suite (`acquireFileLock`, `withFileLock`, and for the domain-list holds `createLockFile`, `keepLockFile`, `liveLockFile`): a lock file whose first line is its holder's token, refreshed every 2 s while held; a waiter takes it over when its holder's process is gone (one process table in the runner) or it was not refreshed for the caller's `staleMs`; a release removes only its own token's file, and an exiting process removes the files it holds. Used by the limiters, the e2e runtime run state, the singletons and the domain-list holds, and the address coverage; it imports nothing of the suite (`tests/scripts/file-lock.test.mjs`) |
| `helpers/limiter.ts` | `reserve(path)`: a cross-worker sliding-window limiter (a lock file of `helpers/file-lock.ts` plus a timestamp log per path under `.auth/limiter/`) that blocks until a slot is free; at most 8 per rolling 60 s for `/sign-in/email` and for `/oauth2/register`, 16 for `/passkey/verify-authentication` (below the limits of [auth](auth.md) §2.7, with a margin for window-boundary effects and the runner's own sign-in), each multiplied by the stack's `SCANTOR_AUTH_RATE_LIMIT_SCALE`; `resetLocks()` |
| `helpers/unique.ts` | `unique(prefix)`: `${prefix}-${workerIndex}-${Date.now().toString(36)}-${rand4}`, lowercase slug ≤ 64 (also exported by `fixtures.ts`) |
| `helpers/openapi.ts` | `OpenApiIndex`: operations by `operationId` (method, path template, parameters, request body, responses, `x-*` extensions) and `validateResponse(operationId, status, body)` (ajv 2020-12, OpenAPI 3.0-style `nullable` converted to type arrays, formats not asserted) |
| `helpers/api-client.ts` | `ApiClient(request, openapi)`: generic `call(operationId, {path, query, body, headers, maxRedirects (0), validate})` resolved through the OpenAPI index returning `{status, headers, body, raw}` (body `{}` when not JSON; a Buffer body is sent as is); never throws on a status: `ok(response)` returns the body of a 2xx or throws `ApiError`; thin typed wrappers for frequent operations using type-only imports from `#shared/types`; 2xx JSON bodies are validated against the operation's response schema, so documentation drift fails tests |
| `helpers/users.ts` | `newApiContext({storageState, headers})` (public origin, `Origin` header, a 150 s request timeout, because `wait` long-polls and slow jobs outlive Playwright's 30 s default), `createUser(adminApi, {prefix, role, …})`, `deleteUser`, `signIn(context, email, password)` (returns the response, also for wrong passwords), `signedInContext(email, password)`, `browserSignIn(page, user, redirect?)`; every sign-in first calls `reserve('/sign-in/email')` |
| `helpers/webauthn.ts` | `installVirtualAuthenticator(page)` → `{listCredentials, setUserVerified, dispose}`; passkey sign-ins reserve `/passkey/verify-authentication` |
| `helpers/mcp.ts` | `TestOAuthProvider`, `issuerOf(origin)`, `registerClient(context, metadata, origin)` (DCR, reserves `/oauth2/register`), `approveAuthorization(session, url, {accept, scope})` (the consent page's `POST /api/auth/oauth2/consent` on the authorize URL's origin with the signed query and the scope), `connectMcp(session, {scopes, consentScope, client?, mcpUrl?})` (401 challenge → discovery → the given client, else one registration → consent → token → connect), `connectMcpWithKey(key, mcpUrl)`, `callJson`, `callError`, `resultText`; redirect URI `http://127.0.0.1:53682/callback` (nothing listens; the code is read from the redirect). Every origin has its own issuer and resource: the public URL by default, the tunnel URL (`env.tunnelMcpUrl`) with a session of that origin; `helpers/mcp-oauth.ts` takes the same `origin`/`mcpUrl` (`authorizationUrl({origin, resource})`, `tokenRequest(request, form, origin)`, `exchangeCode`, `authorize(session, {origin})`, `connectMcpPatiently(session, {mcpUrl})`, `rawMcp(request, headers, payload, mcpUrl)`) |
| `helpers/tasks.ts` | `packTask(dir, {name})` (deterministic tar.gz, manifest `name` rewritten with `yaml`), `copyTask(dir, name)` (a renamed copy for the CLI; `removeDir`), `uploadAndPublish`, `publishAndWait`, `waitForRevision`, `deleteTask`, `fixtureTaskDir(name)`, `exampleTaskDir(name)` |
| `helpers/scans.ts` | `SMALL_SETTINGS` (1 runner × 1 process, 0.25 CPU, 256 MiB), `startScan`, `waitForScanState(api, id, states, timeoutMs)` (long-polls `getScan?wait=50`; throws with the scan's `state`, `stateReason`, `conditions`, scheduling, progress and workers when it settles in another terminal state or times out), `startScanAndWait`, `scanCounts` (`aggregateAnalyses [{$group: {_id: "$status", n: {$sum: 1}}}]`, exact, never the `stats` hints), `cancelAndDeleteScan` |
| `helpers/docker.ts` | `docker(args)` through `execFile` only (never a shell string), `innerDocker` (the `docker` fixture), `CONTAINERS` (the stack's container names, the stand-in tunnel `scantor-tunnel-stand-in` included), `REMOTE_NODE_NETWORK`, `stackEnv()` (the stack's generated `.env`) |
| `helpers/tunnel.ts` | the Cloudflare Tunnel of the stack (§7.3): `TUNNEL_HOST`, `TUNNEL_REFUSED_PREFIXES` and `isTunnelRefusedPath` (mirroring `server/utils/tunnel.ts`, `/dl` included), `newTunnelContext({storageState, headers})` (tunnel URL as `baseURL` and `Origin`, the long-poll timeout), `signInThroughTunnel`/`tunnelSession` (through the limiter, waiting out a 429), `writeTunnelState(file, account, publicState)` (one storage state with the account's session on both origins, since sessions are host-only), `NetworkPeer` and `statusFromNetwork` (busybox `wget` with any `Host` to `orchestrator:3000` from a container on `scantor-sandbox` or `scantor-scripts`, optionally with a network alias), `statusFromTunnelPeer` (the stand-in itself sends the request, for throwaway orchestrators), `TUNNEL_NETWORK`, `containerAddress(container, network)`, `tunnelPeerAddress()` (the stand-in's address on `scantor-tunnel`), `connectToTunnelNetwork(container)` (attaches a throwaway to `scantor-tunnel` and returns its URL there), `orchestratorLookup(host)` (the stack orchestrator's own resolver), `orchestratorLogLines(since)` and `waitForOrchestratorLog(since, predicate)` (the stack orchestrator's JSON log lines) |
| `helpers/amqp.ts` | `connectAsScan(scanId)` (user `scan-<scanId>`, password via `helpers/keys.ts`), `connectAsAdmin()`, `connectAs(user, password)` over `amqps://amqp.<domain>:443/scantor` (Traefik, the test CA); `publish(session, exchange, routingKey, body, properties)` on a confirm channel (`user_id` defaults to the session's user), for security and chaos cases |
| `helpers/keys.ts` | `Keys`/`stackKeys()`: HKDF derivations of [architecture](architecture.md) §9 from the stack's `SCANTOR_SECRET` for white-box tests (`amqpPassword`, `registryPushPassword`, `workerToken` with the worker documents from `listScanWorkers`, `mongoQueryPassword`, `builtinNodeToken`, `toolsCookie`, `editorCookie`); `verifyVectors()` checks them against `corpora/keys-vectors.json` (global setup) |
| `helpers/tar.ts` | `loadTarCorpus()`, `buildCaseArchive(case)`, `buildTarGz(entries)`: hostile archives (traversal, absolute, symlink, hardlink, device, FIFO, backslash, too many files, gzip bomb, PAX records) from `corpora/tar-slip/cases.json`; zip cases and `nameBase64` names are refused (the Go and vitest suites cover them) |
| `helpers/ui.ts` | `gotoWithRetry` (retries only on `net::ERR_NETWORK_CHANGED`), `expectToast(page, text)` (an open item of the "Notifications" region), `openTab(page, name)` |
| `helpers/cli.ts` | `scantor(args, {token, cwd, env, image, input})`: the runner's own `scantor` binary (built from the checkout into the runner image) against the stack and the inner dockerd, or with `image: true` the `scantor:dev` image through the shim pattern (working directory mounted at the same path, the inner Docker socket); always with `SCANTOR_URL`, the empty image prefix and tag `dev`, the test CA and the fixture data sources (`FIXTURE_DATA_SOURCES`); returns `{exitCode, stdout, stderr, json}` (`json` = parsed JSON or NDJSON output) |
| `helpers/fixtures-server.ts` | `FIXTURES_URL`, `GIT_URL`, `GIT_REPOS` (`single`, `multi`, `private`, `diverge`), `PRIVATE_GIT_CREDENTIAL`, `copyGitRepo(request, from)` and `moveGitMain(request, url, branch)` for per-test pull scenarios (§7.9), `fixturesRequests(since)` (the server's request log since a time, through `docker logs --since`) |
| `helpers/parquet.ts` | `readyParquetExport(api, scanId, body?)` (creates a parquet export and long-polls it until ready with its export manifest), `readParquet(buffer, {columns?, json?})` (rows as JSON through hyparquet, zstd through Node's `zlib`: 64-bit integers as numbers, or decimal strings beyond 2^53, timestamps as ISO strings, JSON columns parsed or as text), `parquetSchemaOf(buffer)` (the schema tree of the top-level columns, equal exactly when two parts have the same Parquet schema), `parquetFooterOf(buffer)` (rows, row groups, codecs, sorting columns and the footer key-values such as `scantor.export`, which differ per part), `parseSha256List(text)` (`SHA256SUMS` and the `.sha256` lists), `fetchExportObject(links, pathOrListLine)` (an object path or a `.txt` list line fetched through the export link without a cookie, the redirect pinned to `filesOrigin`, a 429 waited out once), `presignedExportUrl(links, pathOrListLine)` (the presigned URL `/dl` redirects to, which still reaches the stored object after the export is gone), `listedFileLines(links)` (the lines of every `.txt` download list), `dlRequest(url, options?)` (one credential-less `/dl` request without following the redirect; a 429 of the failure limit, which every spec's client network shares, is waited out once) |
| `helpers/opt-outs.ts` | the disclaimer page and the opt-out list: the REST calls of the `disclaimer` and `opt-outs` tags (`getDisclaimer`, `updateDisclaimer`, `createOptOut`, `approveOptOutRequest`, `getOptOutBlocklist`, …), the disclaimer listener's URLs (`disclaimerUrl`, `disclaimerListenerUrl`, `disclaimerTunnelUrl`) and raw requests with any `Host`, `Origin` or `Sec-Fetch-Site` (`disclaimerRequest`), the real form (`encodeOptOutForm`, `postOptOutForm`, `submitOptOutRequest`, `formReference`, `formErrors`), `OptOutCleanup` (deletes the opt-outs and requests a test created, in `finally`), documentation targets varied by the worker index (`exampleDomain`, `docIpv4`, `docIpv6`), waits (`waitForBlocklist`, `waitForOptOut`, `waitForPreviews`, and `waitForEnforcement` until `builtin` and `remote-1` report `enforcing` with `current: true`), `withAddressCoverage(fn)` (a cross-process lock of `helpers/file-lock.ts` for the specs of `optouts/`), the holds of the domain list (§9 rule 19: `withDomainListChange(fn)`, shared, also taken by the `optOuts` fixture and `domainListChangeFixture`, ends once `waitForCompiledList` saw every change compiled; `withQuietDomainList(fn)`, exclusive, and `quietDomainListFixture`), the nodes' tables (`readOptOutTable(node)`: `nft list table inet scantor_optout` from a host-network container of the scantor image on the built-in node or inside the remote node's DinD; `setElements`, `rejectCounter`), `nodeOptOutReport` and white-box helpers (`setRequiredRevision`, `clearRequestEventThrottle`, `insertDocuments`, `formStatusFromSandbox`) |
| `helpers/singletons.ts` | the master-wide singletons of the shared stack: `SHARED_DISCLAIMER_PAGE` (published by global setup), `withDisclaimer(fn)` (a cross-process lock of `helpers/file-lock.ts`, stale after 15 s without a heartbeat, around every change of the disclaimer page; the holder leaves the page published with `{{optOutForm}}`), `resetSingletonLocks()`, `holdDomainList(hold, fn)` (the shared or exclusive cross-process hold of the opt-out domain list behind `withDomainListChange` and `withQuietDomainList`; one shared hold per process, the wait added to the test's timeout), `submitOptOutForm(submission)` (the shared page's form through Traefik, returning the reference) |
| `helpers/fake-daemon.ts` | a node daemon that speaks the node API without Docker (hello, status, assignments) for placement and report cases; it reports `info.optOut` as `applied` with a revision far above any real one and `networks: ["scantor-workers"]` unless a test sets another report (`failed` for `optOutNotApplied`), so fake nodes stay eligible whatever the blocklist; on request it sends node metrics (`fakeMetricsReport`, the same sample in every heartbeat until `setMetrics` takes a new one) and worker metrics (`fakeWorkerMetrics`) in its statuses, never in hello |
| `helpers/orchestrator.ts` | throwaway orchestrators (§8.6): `ThrowawayInfra`, `ThrowawayOrchestrator`; their environment is the stack's `.env` without the Traefik profile, `SCANTOR_DOMAIN`, `SCANTOR_TUNNEL_URL` and `SCANTOR_DISCLAIMER_URL` |
| `helpers/groups.ts` | groups and their spaces: `createGroup(adminApi, {prefix?, name?, memberIds?, canRunPrivileged?, maxWorkers?})` (a `unique()` name), `getGroup`, `addGroupMember`/`removeGroupMember`, `qualifiedName(group, name)` and `qualifiedRevision(group, task, n)` (`<group>/<name>[@<n>]`, sent as one escaped segment by the API client), `listAll` (every page of a list), `deleteGroupResources`, `deleteGroup` (with its `groupDelete` job) and `deleteGroupAndResources` (empties the group space as admin, then deletes the group) |
| `helpers/api-bundles.ts` | `createBundle(api, task, revision, {wait, rebuild})` and `getBundle(api, task, revision, wait)` (`createRevisionBundle`, `getRevisionBundle`), waiting until a bundle settled, and fetching a presigned archive without credentials, streamed and hashed (optionally a byte range); shared by the api, e2e and security specs |
| `helpers/bundles.ts` | the recipient side of bundle runs: `ensureBundle(api, task, revision)` (create or reuse the bundle and wait until it is ready), `downloadArchive(bundle)`/`removeArchive` (the presigned URL into a temporary file, SHA-256 verified), `loadIntoRecipient(path, image)` (streams the archive into `docker exec -i scantor-remote-node docker load`: the remote node's DinD stands in for the recipient's machine) and `removeFromRecipient(images)`, `RecipientFolder` (a fresh directory inside the DinD owned by the recipient's uid, with `write`, `read`, `names`, `entries`, `hashes`, `filesContaining`), `Recipient` (`folder()`, `start`/`run(BundleRunOptions {image, args, mount, env, network, user, timeoutMs})` → `BundleRun` = `docker exec scantor-remote-node docker run --rm … -v <dir>:/work localhost/scantor/<task>:<n> …` with `kill(signal)`, `stop()` and `remove()`, and `cleanup()`), `until`, `readRunDir`/`currentLines`/`parseLines` (`run.json`, the lines of `results.jsonl`, files and their owners), `parseEvents` (the `-o json` events) and `readArchive` (the layers of an archive); argument arrays only, never shell strings |
| `helpers/debug.ts` | (added with `e2e/debug.spec.ts`) minimal attach clients that resume a debuggee waiting for its debugger: DAP for debugpy (`initialize`, `attach`, `configurationDone`), the Chrome DevTools protocol for Node (`Runtime.runIfWaitingForDebugger`), delve's JSON-RPC API v2 (`RPCServer.Command {name: "continue"}`) |

### 7.9 Fixture tasks and fixtures server

- `tests/fixtures/tasks/` (Python; small and fast to build; each has a `.dockerignore`): `schema-zoo` (one
  task-config field per construct of the supported JSON Schema subset ([tasks](tasks.md) §6.4): bounded
  strings and numbers, enum, nullable, array with `uniqueItems`, map, nested object, a discriminated union,
  a `SecretStr` (`writeOnly`) and an upload field; the result echoes the config with the secret's SHA-256
  and carries a FileRef; TypeScript and Go variants to compare describe output are still to be added),
  `netprobe` (TCP connect attempts to the `host:port` targets of its task config, returns reachability; mode
  `env` returns the names of its environment variables; mode `resolve` looks up each name of its task config
  with the system resolver and returns the addresses or the error per name), `nondeterministic` (custom
  schedule yielding random items slowly), `big-result` (exceeds `SCANTOR_MAX_RESULT_BYTES`), `crashy` (modes `exit` (code 3),
  `memory` (allocates beyond its limit), `hang` (past the timeout), `ok`), `no-hello` (an `ENV
  SCANTOR_CONNECTOR_CMD` whose process never sends `hello`: the revision fails at describe), `hostile-label`
  (Dockerfile with forbidden `LABEL`s, literal and ARG-expanded: the revision fails at static), `hostile-output`
  (results, logs and an error with HTML/script strings, ANSI sequences and a `javascript:` link; files
  `x.html`, `x.svg`, `x.png` and a name with CR/LF and quotes), `bundle-probe` (unwrapped `list` template; a
  task config with a `writeOnly` token without default and `failOn`, `retryOn`, `sleepMs`, `writeFile`; `run`
  returns the item, whether a token was given and the token in a `writeOnly` result field, sleeps, raises a
  retryable error for `retryOn` on attempt 1 and a fatal error for `failOn`, and stores one text file: the
  recipient-side cases of the bundle specs).
- `tests/fixtures/scripts/files-report/` (Python script): reads every succeeded analysis of a scan of the `files`
  example task with `ctx.map`, reads their files, writes `files.csv` (one row per analysis in seq order) and
  `summary.json`, reports progress `<n> files read`, checkpoints `{after_seq, analyses, files, bytes}`, and on
  resume copies `files.csv` or `files.csv.partial` from `ctx.resume_outputs`; the result is `{scan, analyses,
  files, bytes, resumed}`. The authorization and security specs build their own small scripts in
  `helpers/security-scripts.ts` (the matrix's `authz` script and the `probe` script, which looks at the platform
  from inside its container).
- Fixtures server (`tests/docker/fixtures/`, image `scantor-test-fixtures:dev`, a Go program on Alpine with
  git): one plain-HTTP port 8089, published on the runner (`http://fixtures.scantor.localhost:8089`) and
  routed by Traefik as `https://git.scantor.localhost` (the test CA's certificate):
  - `/tranco`, `/crux` and `/crux-cache`: the fakes of `internal/templates/templatestest`
    (`NewHandler(DefaultDataSet(now))`), exactly the upstream endpoints of [templates](templates.md)
    §9.5–§9.6 with small deterministic lists relative to the server's start (`/api/lists/date/latest`,
    `/daily_list_id`, `/api/lists/id/<id>`, `/download/<id>/<n>` with CRLF CSVs;
    `data/global/<YYYYMM>.csv.gz`, `data/country/<cc>/<YYYYMM>.csv.gz`, `HEAD` probes;
    `data/<dataset>/manifest.json` and its CSV chunks of 600 rows), plus `GET /healthz`;
  - `/<name>.git/…`: read-only git smart-HTTP (`git http-backend` through Go's CGI handler; uploads only)
    over bare repositories built at image build time (`build-repos.sh`, fixed authors and dates): `single`
    (one task, `git-single`), `multi` (`alpha/` and `beta/`: candidate selection), `private` (Basic auth
    `scantor-test` / `fixtures-token`, a git credential's username and token) and `diverge` (`main`, a
    fast-forward branch `advanced` and an unrelated history `rewritten`);
  - `POST /control/repos {"from": "<name>"}` → 201 `{"name"}` copies a repository for one test (copies of
    `private` stay private); `POST /control/repos/<name>/main {"branch"}` → 204 points its `main` at a branch,
    so pull tests (fast-forward, `gitDiverged`) never share state.
  - `POST /ntfy/`: a ntfy fake (`ntfy.go`) that accepts ntfy's JSON publish and records each message per topic
    with whether it carried `Bearer tk_fixtures-ntfy-token`; `protected-*` topics answer 403 without that token
    and `unavailable-*` topics always 503; `GET /control/ntfy/<topic>` returns the recorded messages oldest
    first (`ntfyMessages` in `helpers/fixtures-server.ts`).
  - `GET /ripestat/data/announced-prefixes/data.json?resource=AS<n>` (`ripestat.go`, tested by
    `ripestat_test.go`): RIPEstat-shaped answers for the opt-out refresh (`{"status": "ok", "data": {"resource",
    "prefixes": [{"prefix", "timelines"}]}}`): `AS64496` → `203.0.113.0/25`, `2001:db8:4000::/36`; `AS64497` →
    `10.0.0.0/8` (dropped as private) and `203.0.113.128/26`; `AS64498` → HTTP 500 (the previous prefixes stay);
    `AS64499` → HTTP 429; any other AS number → an empty list.
  - every request is logged to stdout as one JSON line (`method`, `host`, `path` without the query, `status`,
    `userAgent`, `ms`), so specs can assert what schedulers and test runs fetched and with which User-Agent
    (TPL-008, and the disclaimer URL in the example tasks' User-Agent, CONN-014).
  - a fake DNS server on port 53 (UDP and TCP), published as `1053` on the runner (`172.17.0.1:1053`), a standalone
    `github.com/zmap/dns` server of its own (`dns.go`, zone `fixturesZone`, tested by `dns_test.go`): a single zone
    that answers everything it knows authoritatively (AA=1) with
    no delegations, and NXDOMAIN otherwise (`*.scantor.test`: A, CNAME chains within and across names, NODATA;
    for opt-outs `optout.scantor.test` A `198.51.100.77` and AAAA `2001:db8::77`, `to-optout.scantor.test` CNAME to
    it, and `alias.scantor.test` CNAME `edge.cdn.scantor.test` A `198.51.100.78`, a chain that leaves its domain).
    A node resolver in mode `iterative` with the root servers `172.17.0.1:1053` resolves through it (NODE-041).
    zdns sends every delegated query to port 53, so a fake root on another port can never refer: referrals,
    glue, delegation caching and the server guard are covered by the `internal/resolver` unit tests with the
    dialer's address-rewriting hook, never end to end.

## 8. Suites

Every test carries the FEATURES.md ids it covers as tags (`{ tag: ['@SCAN-012'] }`, §10).

### 8.1 API (`api/`)

One spec per tag of [api](api.md) §4: `health`, `info` (also `getInstanceInfo.disclaimer`, DISC-007), `account`,
`api-keys`, `users`, `credentials`, `disclaimer` (`DISC`: the settings with their merge and revision conflict,
`published` and `formActive`, the preview with its placeholders; edits hold `withDisclaimer`), `opt-outs` (`OPTOUT`:
create, list, get, update and delete of domain opt-outs under `*.example` and DNS-only ones with canonical values,
every refusal (private, too broad, public suffix, reserved, a master host, the aggregate caps) and the 422 without
`confirm`, which create nothing; the export as JSON and text (containment and order only: the list is shared) and the
import of `.example` domains with its merge, its refusals (at most 100 issues, the caps, the 422) and its round trip;
the requests posted through the real form with list, get, approve (all, a subset,
DNS-only, the CNAME default), reject, delete, the bulk delete of a client block, 409 for a decided request and the
derived `expiresAt`; the `optOutRequested` notification with counts only; the opt-outs that add address coverage are
in `optouts/`, §8.8),
`groups` (`GROUP`: group administration and membership with their limits, spaces of every resource kind, names
unique per space and qualified names, the space selectors of lists, references bound to a space, moves with their
conflicts and cascades, group script runs and the restart secrets of another member, the policies of a group space
(worker cap, privileged permission, notifications of every member), `groupInUse` and the `groupDelete` job, and the
user purge, which keeps what the user created in groups, waits while a group scan runs on a personal task and keeps
the personal upload such a scan uses; `api/groups-kit.ts` holds the members of a worker, the group requests by
operationId and the release of a test's groups, whose resources a member moves into its personal space before the
admin deletes the group), `tasks`, `task-files`, `git` (import with candidates, private
repository with a credential, pull with
divergence; URLs with userinfo, `ext::`, `file://` or a leading `-` rejected, redirects not followed, the
imported folder contains no `.git` and no token, error messages redacted; the private-host rule is a
vitest case because the test stack sets `SCANTOR_GIT_ALLOW_PRIVATE=true`), `uploads`, `revisions`,
`test-runs`, `catalog`, `scans` (every lifecycle
transition, idempotent repeats return 200, forbidden ones 409 `invalidState` with `allowed`; retry-failed
only with `scheduling.state` `done`/`failed` and no active retry, `409 nothingToRetry`), `analyses`
(list, `afterSeq`, `fields`, query, aggregate), `exports` (JSONL/CSV, formula escaping, presigned download
headers; parquet exports read with `helpers/parquet.ts`: the summary, the export manifest against its schema,
`SHA256SUMS`, seq-aligned parts with identical schemas, the typed and JSON columns, `fields` refused, export links
issued, revoked and gone, a deleted parquet export's prefix emptied while the scan file it listed stays), `files` (presigned downloads, inline reads paged with `offset`/`nextOffset`), `jobs`, `nodes`
(create, rotate, revoke, built-in node 409 `builtInNode`), `metrics`,
`editor` (session URL, start and stop, `editor` key on `createEditorSession` → 403), `tools`
(`createToolsSession` 302 with the cookie; through the tool hosts, a missing, expired (minted with
`helpers/keys.ts`) or non-admin cookie, a user banned within 30 s, or a call through a non-tool host →
401, and a browser request (`Accept: text/html`) without a valid cookie → 302 to
`/api/tools/session?target=<target>`; a valid admin cookie → 200), `wait` (every `wait` operation,
`Scantor-Wait` header, the per-user cap → 429), `errors` (envelope, `X-Request-Id`, 413, 415, unknown keys
→ `validationFailed`, deny-by-default 404/405, the dashboard listener answers 421 for the editor host),
plus the machine APIs: `node-api` (hello, instance lease with same-engine takeover and conflict 409,
version window 426, assignments long-poll returns early on a new rev, status and logs for workers of
another node ignored, wrong-prefix credentials 401; the 426 case skips itself on the test stack, whose
non-release version `dev` has no version window, and `orchestrator/test/utils/version.test.ts` covers the
window), `runtime-api` (bootstrap shape per role, runner
forbidden on scheduler routes, stale epoch 409, token of a stopped worker 401, presign keeps path-like
names inside the scan prefix and a larger PUT than signed fails) and `registry-token` (GET and POST flows,
scopes intersected, a token for node N1 omits a repository assigned only to N2, catalog only for the
orchestrator credential, revoked node 401). Scripts have two specs ([scripts](scripts.md)): `scripts` (create from
the scaffold, upload with the `workspaceDirty` rule, files, archive, describe, delete cascade: runs, images, folder)
and `script-runs` (end to end with `files-report` on a scan of the `files` task: streaming, file reads, outputs,
checkpoint, result, logs and `logTail`; a sample run with `limit`; cancel with the container removed, outputs kept
and `.partial`; restart with `resume`; secrets returned by name and masked in the log; build failures with
BuildErrors; manifest defaults above the caps (phase `config`); timeout and OOM; the waits; downloads). `bundles`
covers `createRevisionBundle` and `getRevisionBundle`: 201 `queued` then `ready` with a presigned gzip attachment
and the commands; reuse (200) and replacement (`rebuild`, failure, expiry: 201); 409 `revisionNotReady` and
`bundleUnsupported`; 404 without a bundle and for another user's revision; a bundle after the master lost its local
revision image (removed through `helpers/docker.ts`); task deletion removing the object. `tunnel` covers the
Cloudflare Tunnel as a second origin through the stack's stand-in (§7.3): the dashboard, the REST API (an API key,
an upload) and `/mcp` through the tunnel URL; `getInstanceInfo`, `getSetupStatus` and `scantor instance` per origin;
host-only sessions and CSRF per origin (each origin refuses the other's `Origin`); HSTS and the CSP without editor
and S3 origins through the tunnel URL; the passkey RP ID per origin; and a `wait=120` that ends after 90 s through
the tunnel URL.

### 8.2 UI (`ui/`)

| Spec | Covers |
|---|---|
| `auth.spec.ts` | login (password, wrong password, redirect parameter), logout, route guard, banned message |
| `passkeys.spec.ts` | on `freshUser`: add passkey on the account page, sign in with passkey (virtual authenticator), last-credential guard |
| `setup.spec.ts` | setup page against a throwaway zero-user orchestrator (§8.6): token from the log, password and passkey paths, token removed from the URL |
| `consent.spec.ts` | consent page ([mcp](mcp.md) §3.3): client name with "unverified" badge, redirect origin, account email; access level radio ("Read and write" preselected, "Read only" grants only `scantor:read`, "Admin" absent for users and never preselected for admins, unrequested levels disabled); deny |
| `navigation.spec.ts` | sidebar items per role (the Admin group with Groups for admins only), collapse and theme persisted, mobile drawer, Scans badge |
| `overview.spec.ts` | overview page: first-run empty state, active scans, needs attention, recent scans and tasks, platform health for admins |
| `tasks.spec.ts` | list filters (the group filter, the Group and "Created by" columns), wizard (scaffold, git with candidates, upload with `workspaceDirty`), task tabs, unpublished badge, publish → live build log, git pull with divergence, delete with `taskInUse` |
| `revisions.spec.ts` | build log phases, errors of a failed revision, describe view (schema tables, raw JSON); the "Bundle" button (enabled only for ready, unprivileged revisions, the reason as tooltip) and `BundleModal` (warning, create, state and elapsed time until ready, platform, size, expiry, file, the copyable commands, the download as a gzip attachment) |
| `test-run.spec.ts` | schema-driven forms, SSE log and analyses, cancel, files, schema-changed banner |
| `schema-form.spec.ts` | every widget of [ui](ui.md) §6.2 on `schema-zoo`, JSON fallback, "Edit as JSON" round trip, server `configInvalid` mapping |
| `templates.spec.ts` | templates catalog: cards, schema tables, estimates (`cidr` gives "8 analyses (exact)") |
| `scans.spec.ts` | new scan form (estimate, confirmation above the threshold, privileged warning), detail controls per state (retry-failed counts failed and lost analyses), scale and restart modals, the admin-only node allocations dialog and the new-scan form's node allocations (`UI-SCAN-034`…`UI-SCAN-036`); the privileged badge on tasks, revisions and scans, and `canRunPrivileged` in the admin user list ([security](security.md) PRIV-5) |
| `scan-results.spec.ts` | results filters, projection, load more, analysis slideover (attempts, logs, file chips), query console (rejected query shows the path), exports (also a parquet export with its Files column and the download links dialog: the commands, revoking, and through the tunnel the hint with the manifest download disabled); `hostile-output` results, logs, errors and file names render inert as text (no element injected, no script run, ANSI stripped, data links only for `http(s):` with `rel="noopener noreferrer"`, [security](security.md) HDR-5) |
| `scan-health.spec.ts` | conditions rendering (`crashLoop` from a task whose connector is OOM-killed at import, before its handshake (`crashy` `exit` ends the connector after its handshake, which the runtime records as a `crash` analysis error and respawns), `workersPending` from an impossible node selector, `breakerTripped` with resume) |
| `admin-nodes.spec.ts` | the nodes table (`?view=table`): add node shows the token once with join commands, rotate and revoke, built-in node restrictions, node detail |
| `admin-node-canvas.spec.ts` | the node canvas ([ui](ui.md) §5.15, `UI-ADMIN-021`…`030`): the view switch and which view polls, the master, built-in and `remote-1` cards with their node metrics (read only), worker chips of a scan on a fake daemon, dragged positions across a reload, the zoom controls and "Arrange nodes", the cards' controls (edit, cordon, node menu, daemon overrides, "Allocate scan", node allocations edited in the card) on nodes and scans of the test's own, the node page's "Node metrics" and the table's usage columns. The stack holds the nodes of every concurrent spec, so a test that clicks in a card first stores a canvas (UI preference `nodeCanvas`, written by an init script once per tab) that draws that card alone at the top left at zoom 1, far from the auto layout of the others |
| `admin-users.spec.ts` | create, edit, ban (the "cancel all their scans" box is pre-checked), unban, delete with job progress, self-protection |
| `admin-disclaimer.spec.ts` | `/admin/disclaimer` ([ui](ui.md) §5.26, `UI-DISC`): edit, "Insert example", save and the conflict alert, the sandboxed preview iframe, the state card's reasons; every change holds `withDisclaimer` |
| `admin-opt-outs.spec.ts` | `/admin/opt-outs` ([ui](ui.md) §5.27, `UI-OPTOUT`): the requests tab with its filter, the request modal (every field, `?request=`), the approve modal (subset, DNS-only, the confirmation warning), reject, delete and the bulk delete of a block; the opt-out list (add with line errors, edit, two-step remove); the enforcement tab (nodes, refresh, check); the export links and the import dialog (pasted lines with their errors, the 422 confirmation, files, the server's refusals by line); the sidebar badge of pending requests; hostile request text rendered as text |
| `disclaimer-form.spec.ts` | a real browser loads the disclaimer page through Traefik and submits its form, which answers 200 with a reference (the referrer policy and the request-origin rules work together, DISC-004) |
| `admin-groups.spec.ts` | the admin pages of groups ([ui](ui.md) §5.25): the groups list with its search and "New group", the group page with its settings, resources and members, and a delete that a group still holding resources refuses (409 `groupInUse`); every test creates and deletes its own groups and users |
| `groups.spec.ts` | the dashboard of a group member (`UI-GROUP`, [ui](ui.md) §5.25): the wizard and `/scripts/new` creating in a group (also with `?group=`), the group filter, group badges and "Created by" on the tasks, scripts and scans lists, the account's groups; the new-scan form defaulting to the group of the revision's task (and `?group=personal`); "Move task", "Move script", "Move scan" and "Move credential" into a group and back, a taken name staying in the dialog, the credentials page showing one space at a time; and, on a fresh user, the editor asking for a restart after the user joined a group, which mounts the group workspace and opens its task folder |
| `account.spec.ts` / `access.spec.ts` / `credentials.spec.ts` | profile, password, sessions (on `freshUser`); API key shown once with export, alias and API-key MCP snippets, OAuth MCP command, OAuth app revoke; credentials CRUD |
| `editor.spec.ts` | on `freshUser`: editor starts, iframe loads the code-server workbench from the editor origin, new-tab session, stop |
| `admin-tools.spec.ts` | tool links set the tools cookie and reach each GUI through forwardAuth; non-admin gets nothing |
| `tunnel.spec.ts` | the dashboard through the stand-in Cloudflare Tunnel (§7.3) with a session of both origins (`helpers/tunnel.ts` `writeTunnelState`; the tunnel URL's requests are sent from Node like the public URL's): the login form on the tunnel URL, the "Tunnel URL" badge and the hidden Editor link, `/editor` redirected to the overview with its toast and no editor request, the admin tools page's alert in place of the tool cards (API links, health and jobs stay, and so does its navigation entry), a revision's disabled "Download source" with its tooltip, the access page's MCP endpoint, hint and key snippets per origin |
| `scripts.spec.ts` | the script pages of [ui](ui.md) §5.21–§5.24: list and search (the group filter and the Group column), create, files tab, the run form (scan picker, schema form or JSON, secrets, sample and full run), the run page (progress, log polling, outputs, cancel, run again, resume), "Run script" from the scan page, `/editor?script=` |
| `a11y.spec.ts` | on every page: every `button` has an accessible name; canonical names of [ui](ui.md) §11 exist |
| `headers.spec.ts` | the required headers of [ui](ui.md) §13 on every page and on `/api/*` (`Cache-Control: no-store`), `frame-ancestors 'none'` on `/login`, `/setup` and `/oauth/consent`, the editor host's headers; no CSP violation in the console on any page (this decides the inline-script option of [ui](ui.md) §13); no request leaves the dashboard, S3 and editor origins |

### 8.3 E2E scans (`e2e/`)

| Spec | Covers |
|---|---|
| `examples.spec.ts` | every example under `tasks/` (discovered via `tasks/*/scantor.yaml`) is uploaded, published and scanned per a table in `e2e/examples.ts` (`{dir, scan, expect: {state, counts, resultMatch}}`); the spec fails when an example has no entry. Together the examples cover every language (python, typescript, javascript, go) and every template |
| `templates.spec.ts` | template resolution and provenance (`scheduling.resolved`), `expectedTotal`, resume uses the stored resolution |
| `scheduler.spec.ts` | native and custom schedules, checkpoint and resume with epoch + 1, schedule limits, scheduler restarts and `schedulingFailed` |
| `retries.spec.ts` | `taskError` retried with backoff then succeeds, `Fatal` fails without retry, `Retry` delay honoured, timeout, attempts history (≤ 10) |
| `files.spec.ts` | `ctx.files.put` → FileRefs in nested results, presigned download with forced headers, quota |
| `workers.spec.ts` | worker containers: crash loops (a task whose module exits at import inside workers), OOM (`crashy` `memory`), drain and removal, image pull failures, process recycling |
| `placement.spec.ts` | desired workers, capacity reservations, the user worker cap, `workersPending` reasons, `worker.placed`/`worker.pending` events; node allocations and scan node limits on fake nodes in pools of their own (allocated runners wait for their node, a lowered limit drains, the floating runners respect the limits, `PLACE-009`…`PLACE-012`) |
| `lifecycle.spec.ts` | pause/resume, scale workers and processes live (`processes.applied`), cancel (the scan's RabbitMQ user and queue are gone afterwards), retry-failed (new round, exact counts; failed analyses and `lost` ones with a config are reset, `cancelled` ones are not), restart clone, delete → tombstone |
| `breaker.spec.ts` | 100 %-failing scan auto-pauses with `breakerTripped`; resume clears it |
| `privileged.spec.ts` | publishing a manifest with `defaults.privileged: true` fails with a static error for a user without `canRunPrivileged`; for privileged revisions `startScan`, `restartScan`, `resumeScan` and `retryFailedAnalyses` → 403 `privilegedNotAllowed` without the flag; with it, `workersPending` reason `dindUnavailable` (test nodes run `SCANTOR_NODE_DIND=disabled`); a test run of a privileged task runs unprivileged for an owner with `canRunPrivileged` and fails at `static` without it |
| `remote-node.spec.ts` | `nodeSelector.pool = "remote"`: image pulled from the public registry host with a node token over TLS with the test CA (`SCANTOR_CA_CERT`), AMQPS and presigned S3 through Traefik (the public endpoint profile), results ingested, worker logs on demand |
| `node-metrics.spec.ts` | the metrics helper ([nodes](nodes.md) §6.13): NODE-048 reads the shared nodes only (the built-in node's and remote-1's helper: one container of the daemon's image on the host network, `healthy`, and a valid sample of at most 16 interfaces, default-route ones first, without loopback, container or bridge interfaces; values are never asserted, because every node of the stack sees the CI host); NODE-049 on a throwaway node (`ThrowawayNode`): a daemon restart replaces the helper, `docker kill` makes the daemon start it again, and a daemon with `SCANTOR_NODE_METRICS_HELPER=false` removes the one a daemon killed outright left behind |
| `backpressure.spec.ts` | 20 000-analysis `power`-style scan with `SCANTOR_SCAN_QUEUE_MAX_READY=500` completes with exact counts |
| `limits.spec.ts` | oversized result → non-retryable `validation`; too many files; analysis config over the limit fails scheduling; workers/processes above the instance caps → 400; test-run `limit`/`maxAttempts` bounds; concurrent waits and queries above their caps → 429. The build timeout and image-size cap are covered by vitest (pipeline driver with a fake `scantor task build`, §4.2) and `internal/taskpipe` integration tests, because a short build timeout on the shared stack would break every other build |
| `cli.spec.ts` | CLI through the shim: `validate`, `push`, `dev run` (local) and `dev run --remote`, `scans start/watch/pause/resume/cancel`, `uploads create` with a list-template scan, `analyses query`, `export` (also `--format parquet` with `exports links`, `revoke-links` and `exports download --files`, CLI-028), `files get`, `scripts init/push/run --follow/runs …` and `scantor push` of a script folder; `revisions bundle` (download verified against the API's SHA-256, the commands on stderr, reuse, `--force`, `--no-download`, `-o json`); `-o json` NDJSON; exit codes 0/1/2/3; `localhost` rewrite; the group scenario (`CLI-018`…`CLI-022`): an admin's `groups create` (members by email and id), `update`, `members add|remove` and `delete` (exit 2 with `groupInUse` and its counts), members' `groups list|get` and `whoami`, `push --group`, `revisions get`, `scans start` and `scans get` by qualified names (`%2F` through the shim and Traefik), `tasks move` and `scans move` with `--group` or `--personal`, and a non-member's `notFound`; `opt-outs export` and `import` (`CLI-024`, `CLI-025`); `scans allocate` and the node allocation flags of `scans start` (`CLI-026`, `CLI-027`) |
| `bundles.spec.ts` | the recipient side of bundles ([runtime](runtime.md) §15.7–§15.9): a bundle of `tasks/echo` and of the `bundle-probe` fixture is downloaded, loaded into the remote node's DinD, which stands in for a machine with only Docker, and run there: defaults, results directory and file owners; config, settings, `--processes` and `--limit` overrides with secrets masked; `--describe` (human and `-o json`); a local file at an upload field; retries, failures and log tails; SIGINT and `docker stop`; a missing mount and a non-empty `--out`; streaming of an unlimited schedule and `-o json` events; a run under `--network none` |
| `exports-parquet.spec.ts` | RES-026: a small scan of the `files` example (several parts with the stack's part bounds in `stack.env`); the `wgetTables`, `wget`, `aria2c` and `verify` commands of `getExportLinks` run verbatim in temporary directories with the stack's CA (`WGETRC` with `ca_certificate`, `HOME/.aria2/aria2.conf` with `ca-certificate`, `CURL_CA_BUNDLE`), every listed file lands in `files/<seq>/<fileId>/<safeName>` (`wgetTables` alone: no file, and `verifyTables`, `sha256sum -c SHA256SUMS`, passes), `sha256sum -c` passes, deleted and truncated files come back on a second run and an unchanged directory downloads nothing |
| `opt-outs.spec.ts` | DNS refusal of the opt-out list (OPTOUT-005): a DNS-only opt-out of `optout.scantor.test` makes the node resolver answer NXDOMAIN for `x.optout.scantor.test` and for the CNAME `to-optout.scantor.test` (`netprobe` mode `resolve` on a node whose resolver uses the fixtures DNS, as in `node-resolver.spec.ts`), and `info.resolver.stats.blocked` grows; DNS-only opt-outs never advance `requiredRevision`, so the spec runs in the parallel `e2e` project |
| `debug.spec.ts` | `scantor dev debug` for every language: the debug port opens, `helpers/debug.ts` attaches and resumes, the analysis completes. For Go this proves that `dlv exec` passes fds 3/4 to the debuggee (otherwise the connector must use `SCANTOR_PROTOCOL_IN_FD`/`SCANTOR_PROTOCOL_OUT_FD`, [protocol](protocol.md) §10) |
| `scaffold-matrix.spec.ts` | §6 |

### 8.4 MCP (`mcp/`)

| Spec | Covers |
|---|---|
| `tools.spec.ts` | `tools/list` equals the curated table of [mcp](mcp.md) §5 and [api](api.md) §10 (names, levels, annotations), names `^[a-z0-9_]{1,64}$`, descriptions present, read-only annotations follow GET/`x-read-only`, `destructiveHint` follows `DELETE`/`x-destructive`; level filtering of `tools/list` and `tools/call` (`scantor:read` sees no write tools; the admin tool only for admins with `scantor:admin`); `untrusted_data` wrapping; structured JSON errors; `wait` clamped to 50; `read_analysis_file` content paged with `offset`/`nextOffset`; `start_script_run` without `settings.limit` answers `confirmationRequired`; the 12 disclaimer and opt-out tools only for admins, request text and opt-out values wrapped as `untrusted_data` with the note that names anonymous visitors of the disclaimer page, `destructiveHint` on `update_disclaimer`, `approve_opt_out_request`, `create_opt_out` and `update_opt_out`, and MCP approvals bound by the same rules and `confirm` (OPTOUT-008; `update_disclaimer` holds `withDisclaimer`) |
| `oauth.spec.ts` | discovery documents; DCR with http loopback, private-use-scheme and allowed https redirects, https loopback redirects and non-loopback redirects outside `SCANTOR_MCP_ALLOWED_REDIRECT_ORIGINS` rejected at registration and at authorization; a CIMD `client_id` whose metadata host is private is refused (the positive CIMD path is a vitest unit test, §4.2); PKCE code flow; consent level selection; `scantor:admin` stripped for non-admins; refresh; `revokeOAuthApp` → next call 401; banned user → 401 |
| `apikey.spec.ts` | `default` and `editor` API keys on `/mcp` (level `write`; `admin` only for an admin's `default` key); an admin's `editor` key has no admin tools; an invalid key gets 401 with the OAuth challenge ([mcp](mcp.md) §3.7) |
| `agent-loop.spec.ts` | a serial loop using tools only: `create_task` (python, template `range`) → `read_task_file` (manifest, entry) → `write_task_files` (change `run`) → `test_task` (`wait=50`) → `publish_revision` (`wait`) → `start_scan` → `get_scan` (`wait`) until completed → `query_analyses` → `aggregate_analyses` → `export_scan` → `get_export`; asserts `{untrusted_data: …}` wrapping on analysis content and structured build errors after a deliberately broken edit |
| `limits.spec.ts` | 256 KiB response cap with the truncation note (a `query_analyses` call whose rows exceed it) |
| `guides.spec.ts` | server instructions (present, ≤ 8 KiB, every tool they name exists), guide resources and `get_authoring_guide` for every row of `schemas/languages.json` |
| `tunnel.spec.ts` | through the stand-in Cloudflare Tunnel (§7.3): the `/mcp` challenge and the discovery documents name the tunnel URL's issuer and resource; the SDK's OAuth flow and the manual PKCE flow with a session of the tunnel URL yield tokens for `<tunnel URL>/mcp`; a token of one origin gets 401 on the other's `/mcp`; authorize and token requests for the other origin's resource get 400 `invalid_target`; an API key works on both |
| `drift.spec.ts` | every MCP tool name and `scantor <command>` mentioned in `skills/**` and `docs/guide/*.md` exists (tools from `tools/list`, commands from `docs/guide/cli.md`, which `just docs` generates from the cobra command tree), and guide code snippets match the files in `tasks/` they claim to include |

### 8.5 Authorization matrix (`authz/`)

`openapi-lint.spec.ts` fails when an operation lacks `x-scantor-scope` or `x-mcp`, when `x-admin-only`
disagrees with scope `admin`, when the scope disagrees with the route prefix ([auth](auth.md) §5.4), when
`x-session-only` appears with a scope other than `owner` or `admin`, when `x-destructive` appears on a
`DELETE`, when an `operationId` is duplicated or not camelCase verb-first, when a machine operation (scope
`node`, `worker`, `scriptRun`, `setup` or `tools`) has `x-mcp: true`, when a request body has no schema, or when
a route file exists without OpenAPI metadata ([api](api.md) §1.1).

`matrix.spec.ts` is generated at runtime from the OpenAPI document. Its principals, seeded resources,
expectations per scope and the additional generated cases (create references, lists, caller-scoped names,
editor key, injection, the MCP half, ordering) are specified in [security](security.md) §7; this section
fixes the mechanics:

- The `authz-setup` project (`authz/seed.setup.ts`) seeds tenants **A** and **B**, the users **M** and **X**, group
  **G** and the admin's credentials through the API (four sign-ins through the limiter, one each for A, B, M and X;
  the admin reuses the global setup session), uses `remote-1` as node N1, derives worker tokens with
  `helpers/keys.ts`, completes a sample script run of A's script `alpha` and keeps its token, and writes the files of
  its run (`runFile`, `helpers/authz-seed.ts`): the session of each user in `.auth/authz-<run>-<a|b|m|x>.json` and
  every id and credential in `.auth/authz-<run>-seed.json` (credentials, so never in `test-results`), where `<run>`
  is a hash of the run's output directory, so concurrent runs against a kept-alive stack never share tenants. The
  `authz-teardown` project deletes G and the users. The generated tests read the seed file and run in parallel.
- Groups ([security](security.md) §7): the seed also creates the users **M** (a member of G only, with no personal
  resources) and **X**, and the group **G** (admin-created, named with the run's prefix `authz-<run>`, members A, M
  and X). G's space holds a resource of every kind, made by different members (A's task `alpha`, the name of A's
  personal task too, its ready revision, upload, credential, script and export; M's test run, scan, script run and
  bundle; X's upload and X's scan of G's revision, cancelled at once), and X is removed from G before the seed ends,
  as the ex-member. G's representations, read as M,
  are fingerprinted like A's, so neither B's nor X's attempts may change them. Group resources outlive the purge of
  their creators: the teardown empties and deletes every group with the run's prefix (also one a failed case left
  behind) before it deletes A, B, M and X.
- The principals `mSession`, `mKey`, `xSession` and `xKey` join those of A and B (`helpers/authz-matrix.ts`).
  `idsOfG` gives G's ids: A's parameter map with every space-bound id replaced by G's resource (account-scoped and
  platform ids stay A's), and `{group}` is G in both maps. A factory in `authz/requests.ts` may add an `intoGroup`
  variant, a create or move whose target space is `{group}`, which the target-space cases use for the operations
  that take one (a `group` in the body or the query, `takesTargetSpace`).
- The disclaimer page and opt-outs ([security](security.md) §7 case 18): the seed creates a DNS-only opt-out
  `authz-<run>.example` (`blockAddresses: false`, which never advances `requiredRevision`) and posts one opt-out
  request through the real form; their ids are ordinary parameters (`{optOutId}`, `{optOutRequestId}` in `PARAMS`,
  never owner parameters), and the teardown deletes both. The admin's `valid` bodies change nothing shared
  (`updateDisclaimer` re-sends the current values under `withDisclaimer`), the `safe` variants are refusals
  (`rejectOptOutRequest` with a note of 1001 characters, `createOptOut` with `not a target`, `approveOptOutRequest`
  with an unknown value, `updateOptOut` and `updateDisclaimer` with `{}`), the deletes run on throwaway copies, and
  `deleteOptOutRequests` selects `198.51.100.0/24`, which holds no request of the suite.
- `authz/requests.ts` is the parameter map and the body map: values for every path parameter name and a
  factory per `operationId` that receives the seeded ids. The matrix fails for an operation whose
  parameters, request body or required query parameters have no entry, so new routes cannot skip it.
- Reads run first; destructive operations (`DELETE`, `x-destructive`, cancel, retry, ban, rotate, revoke) run last
  against throwaway copies created per case, in an order that keeps a parent alive until the operations on its
  children were tried (`deleteTask`, `deleteScan`, `deleteScript` and `deleteExport`, whose links `revokeExportLinks`
  addresses, come last). After B's attempts, A's resources are unchanged (hash of A's GET representations before and
  after).
- The `scriptRun` scope is checked twice: from the runner every credential gets 403 (the peer check runs first),
  and from a throwaway container on `scantor-scripts` (`fetchFromScriptsNetwork` in `helpers/security-scripts.ts`)
  every credential but the token of a running run gets 401, the token of A's ended run included.
- The tunnel case ([security](security.md) §7 case 10) sends every operation below a refused prefix of
  `helpers/tunnel.ts` (every `node`, `worker`, `scriptRun` and `tools` operation must lie below one) through the
  stand-in tunnel (§7.3) with its principal's real credential (a throwaway cordoned node's token, A's worker and
  script-run tokens, an admin's tools cookie and session, A's session) and expects 404 `notFound` with the
  deny-by-default message; the control on the public URL must not be that answer (destructive operations go there
  without a credential, so it changes nothing), and `listNodes`, `getAccount` and `getHealth` answer through the tunnel
  URL as on the public URL.

### 8.6 Security (`security/`)

Corpora-driven and white-box specs for the [security](security.md) §6 catalogue, under the names
security.md cites (`tests/security/<name>.spec.ts`); the other mitigations are covered by the `api`,
`e2e`, `ui`, `mcp` and `authz` specs it names.

| Spec | Corpus / method | Expected |
|---|---|---|
| `dockerfile-policy.spec.ts` | `corpora/dockerfile-policy/*` through `uploadTask` (a sample per rule, including `FROM 0.0.0.0:5000/x` and `FROM [::]:5000/x`); plus a build-phase case: a task whose earlier stage is `FROM` a fixture image with an `ONBUILD` trigger, built locally in the inner dockerd by the spec (`scantor-test-onbuild:dev`, label `scantor.test=true`) | static cases: revision `failed`, `errors[0] = {phase: "static", file: "Dockerfile", line, message}` as in `expect.json` (the unspecified-address hosts are rejected by BLD-2/D5); the exploit case `COPY --from=localhost:<port>/tasks/<victim>` never yields the victim's files; the `ONBUILD` case: revision `failed` with `phase: "build"` and an error naming the image and its Dockerfile line ([security](security.md) BLD-7) |
| `hostile-labels.spec.ts` | (1) a task with forbidden `LABEL` keys (static and ARG-expanded); (2) defence in depth: a pre-built image carrying `traefik.*` and `com.docker.compose.project=scantor` labels is pushed with the orchestrator registry credential and a ready revision's digest is swapped to it (white-box via `mongosh`), then scanned | (1) static rejection; (2) the worker container's labels are the managed values (`docker inspect`), Traefik's router list has no router from it, requests to the dashboard host still reach the orchestrator |
| `tar-slip.spec.ts` | `corpora/tar-slip/cases.json` via `uploadTask` and `corpora/paths/cases.json` via `writeTaskFiles`/`deleteTaskFile`/`readTaskFile` | 422 `invalidPath` or 413; workspace unchanged (pack hash), nothing written outside the task folder |
| `query-injection.spec.ts` | `corpora/query-injection/cases.json` via `queryAnalyses`, `aggregateAnalyses`, `exportScan` | rejected cases 400 `queryRejected` with `details.path`; scope-override attempts (`{"scanId": {"$ne": null}}`, `$facet`→`$lookup`, `$unionWith`) return only the caller's scan; `$function`/`$where` rejected; connected directly as `scantor_query` (password from `helpers/keys.ts`), a `$where` find fails (`--noscripting`) and an `insertOne` is unauthorized |
| `cross-scan.spec.ts` | `helpers/amqp.ts` as `scan-<B>` | publish with routing key `<A>` refused by the broker; a spoofed `user_id` closes the channel; body claiming `scanId: A` with routing key `<B>` writes only `B-<seq>`; seq −1 / 1.5 / 2^53 and a round above the scan's round rejected; an oversized result becomes a `failed`/`validation` analysis while other scans keep ingesting; a message without `user_id` → `security.ingestRejected` event and no document |
| `banned.spec.ts` | ban a user (`freshUser`) holding a session, a `default` key, an `editor` key, an MCP OAuth token, MCP via API key and a tools cookie (admin) | every user principal rejected within the 30 s cache, keys and OAuth consents gone, editor stopped; with `cancelScans` the scans are cancelled, without it the scan's workers keep their tokens and the scan completes ([auth](auth.md) §5.7) |
| `setup-token.spec.ts` | a throwaway orchestrator (`scantor-test-setup-*`, label `scantor.test=true`, private infrastructure below), `SCANTOR_COMPONENTS=api`, no `SCANTOR_ADMIN_*` | `GET /api/setup/status` public; `createSetupAdmin` without or with a wrong token → 401 `setupTokenInvalid`; the token from its log → 201; again → 409 `setupCompleted`; a passkey setup token is single use |
| `insecure-secrets.spec.ts` | throwaway orchestrator containers ([security](security.md) CFG-2): public mode by a non-loopback `SCANTOR_PUBLIC_URL` or `SCANTOR_EDITOR_URL`, by `COMPOSE_PROFILES=traefik`, by a set `SCANTOR_TUNNEL_URL`, or by a non-loopback `SCANTOR_BIND_ADDRESS`/`SCANTOR_ADMIN_BIND_ADDRESS`; offenders: any variable ending in `-insecure-dev` (including one the orchestrator does not read) and short core secrets; plus an editor URL with the same origin as the public URL | in public mode: exit code 1 within 30 s and a log line naming each offending variable and no value; with `SCANTOR_ALLOW_INSECURE_DEFAULTS=true` the guard passes; all-loopback settings without Traefik pass; the same-origin editor URL always exits 1 |
| `auth-endpoints.spec.ts` | better-auth surface | each endpoint outside the HTTP allowlist ([auth](auth.md) §2.5) → 404; no other better-auth endpoint than those of [api](api.md) §3 reachable with a session; session `Set-Cookie` attributes; the client IP of sign-ins through Traefik, straight to the dashboard listener and from `scantor-sandbox` (never a forwarded value); API keys rejected on `/api/auth/*`; the rate limits are in `rate-limits.spec.ts` |
| `rate-limits.spec.ts` | throwaway orchestrators | the 11th sign-in within a minute with rotating `X-Forwarded-For` → 429 with `SCANTOR_TRUST_PROXY=false` and with `true` from a peer outside `SCANTOR_TRUSTED_PROXIES`; with the runner as the trusted proxy the rightmost entry is the client; the other per-IP auth budgets ([auth](auth.md) §2.7), so the suite's own budget (§9) is untouched |
| `tunnel.spec.ts` | the stack's stand-in Cloudflare Tunnel (§7.3), containers on the internal networks and throwaway orchestrators ([security](security.md) TUN-1…TUN-3, TUN-7) | the tunnel host straight to the dashboard listener and any other host from the tunnel's peer → 421 `text/plain`, with a rate-limited warning per kind; Traefik has no route for the tunnel host; containers on `scantor-sandbox` and `scantor-scripts` → 421 (one there with the alias `cloudflared` would take the name over from the stand-in, so that case is in the chaos project, §8.7); the session IP and the access log's `clientIp` of a tunnel sign-in are the address the tunnel appended to `X-Forwarded-For`, never a client-supplied entry; the refused prefixes → 404 before the body limit (413 on the public URL) and before any credential (no principal in the access log); a throwaway attached to `scantor-tunnel` without `SCANTOR_TUNNEL_URL` treats the tunnel's peer as an ordinary client, redeployed with it the same requests are refused; invalid tunnel URLs and the `cloudflare-tunnel` profile without one (and without a disclaimer URL) exit 1 naming `SCANTOR_TUNNEL_URL`; TUNNEL-019: a throwaway with only `SCANTOR_DISCLAIMER_URL` answers cloudflared's requests on `:3000` with 421, also from a stale address in the `scantor-tunnel` subnet ([security](security.md) TUN-9) |
| `disclaimer.spec.ts` | the disclaimer listener through Traefik, the stand-in tunnel and from containers on `scantor-sandbox`; throwaway orchestrators for the limits and the unpublished states ([security](security.md) DSC-1…12) | DISC-003: another host name → 421 (port ignored), `/api/health`, `/_nuxt/x` and `/mcp` → 404, the headers (CSP, nosniff, `referrer-policy: same-origin`, HSTS, `cache-control: no-store`), 404 while unpublished, the disclaimer host on the dashboard listener → 421; DISC-004: form errors 400 with the values kept, 415, 413 at 64 KiB, 403 for `Origin: https://evil.example`, for `Origin: null` with `Sec-Fetch-Site: cross-site` and for a `scantor-sandbox` peer, the honeypot, the success reference, no hint about existing opt-outs; DISC-005 on a throwaway orchestrator with the shipped limit and 1000 seeded pending requests: the per-network and per-block hourly limits, the burst 429, the GET limit, the pending cap 503; DISC-006: the page through the stand-in tunnel |
| `csrf.spec.ts` | cookie-authenticated mutations | foreign or missing `Origin` → 403; the editor origin is never trusted; API keys need no `Origin` |
| `compose-lint.spec.ts`, `env-example.spec.ts` | the compose files and `.env.example` (no stack needed) | thin wrappers that run the rule functions of `scripts/lint-compose.mjs` and `scripts/lint-env.mjs` (§11), so the same rules fail `just lint` early and appear in the security project and TESTS.md |
| `traefik.spec.ts` | the stack's Traefik | `http://` redirects to `https://`, the test CA's certificate is served for every host and the SNI TCP router, each host routes to its target, the dashboard API needs the tools cookie |
| `secrets-masking.spec.ts` | `schema-zoo` with `writeOnly` fields | `"***"` in scans, test runs, analyses, exports (JSONL, CSV and the parquet tables) and MCP; aggregations referencing a secret path rejected; values reach the task (asserted inside the task result as a hash); `getInstanceInfo` shows no secret values |
| `editor-isolation.spec.ts` | two users (`freshUser`) with editors | the dashboard listener answers 421 for the editor host and the editor listener 421 for any other host; the editor origin answers nothing but the proxy and `/_auth`; a session code is single-use and bound to its user (B cannot reach A's editor); the `scantor_editor` cookie is host-only and HttpOnly and stops working after the editor is stopped or restarted; a request to the editor origin carrying only the dashboard session cookie is not authenticated; a foreign-`Origin` WebSocket upgrade → 403; `Set-Cookie` from code-server never reaches the browser; a code-server socket replaced by a symlink (to `/var/run/docker.sock`, via `docker exec` in the editor) is refused; a POST to the dashboard API with `Origin: <editor origin>` and a session cookie → 403; a master worker cannot connect to the editor container |
| `sandbox.spec.ts` | `netprobe` on the built-in node and the remote node | the worker's `HostConfig` matches the hardening profile; master workers cannot reach mongo, mongo-express, the registry or the RabbitMQ management API (which rejects the scan user) without credentials; mode `env` shows no `SCANTOR_WORKER_TOKEN`; a test run of `netprobe` (network `scantor-egress`) reaches no platform service either; `169.254.169.254` unreachable where `egressDenyApplied` is true (skipped with a warning otherwise); the netpol helper's container runs `node netpol-apply` with its input on stdin and keeps its hardening, and the opt-out table is checked next to the egress chain (SEC-029) |
| `node-metrics.spec.ts` | the metrics helpers of the built-in node and remote-1, read only ([security](security.md) §6.28) | SEC-030: the container spec field by field (image, command, user 65534, host network, no capability, read-only root, tmpfs `/run`, no mounts or ports, limits, log driver, healthcheck); SEC-031 through `docker exec`: uid and gid 65534, every capability set empty, `NoNewPrivs`, no socket among PID 1's file descriptors, no `SCANTOR_*` variable or token, the root (also `/tmp`) not writable |
| `script-runs.spec.ts` | the `probe` script ([security](security.md) §6.20) | the script-run container's `HostConfig` (no added capability, no mounts, the network `scantor-scripts` only, the runtime healthcheck); from inside it RabbitMQ, a public address and a worker are unreachable; its token works only on its own scans (another scan → 404), not from outside the network (403) and not after the run ended (401); an admin cannot bind another user's scan (404); its secrets are masked in the log |
| `downloads.spec.ts` | `hostile-output` files `x.html`, `x.svg`, `x.png` and a name with CR/LF/quotes | html/svg served as attachment with `application/octet-stream`; png inline as `image/png`; the name sanitised in `Content-Disposition`; unsigned GET → 403; a foreign-origin preflight refused; revision source downloads are `application/gzip` attachments; the export manifest of a parquet export is an attachment like an export (RES-019); links expire; inline file reads (`readAnalysisFile`) answer only JSON, html/svg as `utf8` strings and png as `base64` |
| `export-links.spec.ts` | export links of a ready parquet export ([security](security.md) DL-8…DL-16) | SEC-032: `/dl` answers 302 with an empty body to a presigned `SCANTOR_S3_PUBLIC_URL` GET (attachment, `application/octet-stream`, `X-Amz-Expires=600`, `no-store`, `no-referrer`), HEAD to a presigned HEAD, without cookies; malformed paths, tampered or foreign link tokens and file seals and percent-encoded paths → 404 `no download at this link`, dot segments → 400, POST → 405 with `Allow: GET, HEAD`, never HTML; SEC-033: no link in `getExport`, `listExports`, MCP results, the tables, the export manifest, the lists or the orchestrator's log (`sdl_***`); the 410 cases of RES-025. The failure limiter is a vitest case only (every spec shares one client network) |
| `bundles.spec.ts` | a ready bundle of `tasks/echo`, unpacked with every layer ([security](security.md) §6.21) | no HKDF-derived value of `helpers/keys.ts`, API key (`sk_scantor_` + 64 letters), stack hostname, `SCANTOR_REGISTRY_PUBLIC_HOST`, `localhost:<registry port>/tasks` or owner, task or revision id in any byte; `manifest.json` `RepoTags` and the `index.json` annotations name only `localhost/scantor/<task>:<n>`; the image config has the entrypoint `/scantor/scantor runtime bundle`, the runtime healthcheck, `WorkingDir` `/work` and no `scantor.*`, `com.docker.compose.*` or `traefik.*` label; `/scantor/bundle.json` validates against `schemas/bundle.schema.json` |

The node resolver's container spec runs on a throwaway node daemon in its own DinD (the egress-helper pattern of
`sandbox.spec.ts`, with the stack's DNS settings): field by field (host network, the capabilities, read-only rootfs,
restart policy `no`, the healthcheck turning healthy, only `<gateway>:53` bound, one resolver per node, the probe
container; NODE-036). The client ACL (NODE-042) only reads the shared nodes: the built-in node and remote-1 answer
their worker network and refuse the same query from another network of their host (`scantor`, `bridge`).

The test-created orchestrator containers (`helpers/orchestrator.ts`) never run the reconciler
(`SCANTOR_COMPONENTS=api`), so their boot sweep cannot delete the main stack's per-scan RabbitMQ users. They
share only the stack's RabbitMQ (boot step 5 only asserts the global topology, which is idempotent) and get
private infrastructure for the rest (`ThrowawayInfra`, one per Playwright worker in the security specs): a
single-node MongoDB replica set, because boot step 2 creates or updates the global `scantor_query` user with a
password derived from the throwaway's own secret, which would break the stack's query client; a
Docker-in-Docker engine mounted as `/var/run/docker.sock`, because the `api` component's editor boot sweep
removes every editor container its own database does not know; and a RustFS. Every orchestrator on one
infrastructure gets a database and a bucket of its own, so each starts with zero users. They mount none of
the stack's volumes: their registry key files land in a container-local directory, so they never touch the
main registry's JWKS. Their environment is the stack's `.env` without the Traefik profile, `SCANTOR_DOMAIN`,
`SCANTOR_TUNNEL_URL` and `SCANTOR_DISCLAIMER_URL` (empty: a copied disclaimer URL would make every throwaway a public
deployment and turn cloudflared peers on `:3000` into 421s; DISC-005 and TUNNEL-019 set it explicitly), so they are
no public deployment unless a test makes them one; a throwaway that sets the tunnel
URL joins `scantor-tunnel` (`helpers/tunnel.ts` `connectToTunnelNetwork`) and resolves the stand-in tunnel there as
its `cloudflared` (`security/tunnel.spec.ts`), and its Docker daemon has no `scantor-sandbox` or `scantor-scripts`,
so it excludes no subnet.

### 8.7 Chaos (`chaos/chaos.spec.ts`)

A deterministic subset: each case asserts only the final state and exact counts (via `scans.counts()`),
never timing. Cases run serially after all other projects.

| Case | Injection | Expected |
|---|---|---|
| runner killed | `docker kill` one runner of a `sleep` scan while analyses are in flight | scan `completed`; `succeeded == total`; one document per seq |
| orchestrator restart | `docker stop` the orchestrator during a running scan of about 60 s (longer than the drain and the boot together), a running build and a running script run (a ticker printing one numbered line a second for 150 s), read the scan, the build job and the run with `mongosh` and the run's container with `docker inspect` while it is stopped, then `docker start` it with MongoDB paused, which holds the boot window open (API-010) | scan `completed` with exact counts (recount is authoritative); no `node.offline` event for the built-in node or `remote-1` and no lost worker, checked two detection ticks after the offline grace that follows the boot; the interrupted build is rebuilt from its stored snapshot; the script-run container kept running, the run is adopted and ends `completed`, and its log holds every tick exactly once with contiguous line numbers (CHAOS-010) |
| RabbitMQ restart with delayed retries | a flaky task with a fixed 30 s backoff; while every analysis is retrying, `docker stop` RabbitMQ until `/api/health` reports it down, then `docker start` it (a `docker restart` takes about 3 s, inside the 3 s health cache) | `/api/health` 200 `degraded` meanwhile; queue, retries and the scan user survive; retries delivered after the restart; exact final counts |
| pause/resume with delayed messages | pause while retries are delayed, wait 30 s, resume | exact final counts; no analysis lost |
| cancel with in-flight work | cancel a `sleep` scan with busy processes | `cancelled`; RabbitMQ user and queue gone; no `pending`/`retrying` documents after quiescence; counts stable over 30 s |
| delete with a result backlog | `docker pause` the orchestrator for 20 s while a fast scan keeps publishing results (they queue in `scantor.results.ingest`), `docker unpause`, then immediately cancel and delete the scan | tombstone `deleted`; zero analyses for the scan after 60 s (no resurrection); queue and RabbitMQ user absent |
| duplicate result | re-publish a captured result message as the scan user | counts unchanged |
| non-deterministic schedule | `nondeterministic` scan; kill the scheduler after `scheduling.confirmed > 0` | scan `failed`; `scheduling.error.message` contains "schedule() is not deterministic" |
| remote node partition | `docker network disconnect` the remote node (`scantor-remote-node` from `scantor-remote`) for 40 s (> `SCANTOR_NODE_OFFLINE_AFTER`), then reconnect | node `offline` then `online`; its workers `lost` and replaced; scan `completed` with exact counts; stale containers removed after return |
| lost analyses retried | a `throws` scan whose analyses are `retrying` with a long `backoff.initialMs`; delete the scan queue with its delayed messages through the RabbitMQ management API (the reconciler recreates it empty) | after `SCANTOR_SCAN_STALL_AFTER` the documents are `lost` with their config and the scan ends; `retryFailedAnalyses` resets them; scan `completed` with `succeeded == total` |
| cloudflared impersonated | `docker stop` the stand-in tunnel, then a container with the network alias `cloudflared` on `scantor-sandbox`, and one on `scantor-scripts`, as the only answer to the name (the orchestrator's own resolver returns its address); `docker start` the stand-in afterwards | its tunnel-host requests → 421 across several lookups, its public-host requests → 200 (the sandbox and scripts subnets never count, TUN-1); the tunnel URL serves again once the stand-in is back |
| broker alarm | lower RabbitMQ's memory watermark (`rabbitmqctl set_vm_memory_high_watermark absolute 1`) during a running scan, restore it after 20 s | while the alarm lasts `startScan` returns 503 `brokerAlarm` and the running scan shows the `brokerAlarm` condition; afterwards the condition clears and the scan completes with exact counts |
| node resolver restart | `docker stop -t 30 scantor-node` inside the remote node (remote-1's daemon), with the resolver still answering the worker network, then `docker start scantor-node`; then `docker kill` remote-1's resolver | the resolver keeps answering while the daemon is stopped; the new daemon instance adopts it (same container id and `StartedAt`, same spec) and reports it `ready`; after the kill the daemon starts the same container again (within 120 s) and it is `ready` and answers again (NODE-040) |
| parquet export across an orchestrator restart | `docker stop` the orchestrator as soon as the first part of a 60-part parquet export of a fast probe scan is committed; read the export and its job with `mongosh` while it is stopped; then `docker start` it | while stopped the export is `running` with its committed parts and the job `queued` with its attempt refunded; afterwards the export is `ready` and complete with 60 parts, the job `succeeded` after 1 attempt, the parts committed before the stop keep their paths and SHA-256 in the export manifest, and every seq appears exactly once (RES-027) |
| daemon overrides across an orchestrator restart | set a daemon override on the built-in node before the orchestrator-restart case, reset it in `finally` | the override and the reported daemon configuration survive the orchestrator restart, because the built-in daemon keeps its instance (NODE-046) |

Excluded because they cannot be made deterministic in this environment: retry-failed racing late results,
killing the orchestrator exactly between a `bulkWrite` and the counter update, disk alarms, clock-skew
injection. They are covered by Go/vitest unit tests of the involved functions.

### 8.8 Opt-outs (`optouts/`, serial)

The specs that opt out addresses run in the serial project `optouts` after the parallel projects (§7.5) and hold
`withAddressCoverage`: every such opt-out advances `requiredRevision`, which in strict mode briefly keeps workers off
every node until both report the new revision, and their assertions on revisions and the nodes' tables would see each
other's opt-outs.

| Spec | Covers |
|---|---|
| `address-opt-outs.spec.ts` | OPTOUT-001 (the creation of ip, cidr and AS-number opt-outs) and OPTOUT-003: the refresh resolves `optout.scantor.test` through the fixtures DNS and expands `AS64496` (both families), `AS64497` (the private prefix dropped) and `AS64498` (a failure keeps the previous prefixes); additions are compiled without an admin step with `changedAt` set; `revision` and `requiredRevision` advance, and `requiredRevision` returns to null when no address is left; `checkOptOut`; OPTOUT-012: an import of an address, a range and an AS number with `confirm: true` is compiled like creates, and its export imports back unchanged without a confirmation |
| `enforcement.spec.ts` | OPTOUT-004: both nodes apply `inet scantor_optout`; one `netprobe` connect per container to an opted-out TEST-NET address fails with errno 113 on both nodes and the rule's `counter` grows; after the deletion the table no longer holds the element (no timing-based control: the kernel rate-limits ICMP errors, and a CI network may answer TEST-NET itself). OPTOUT-006: strict placement leaves a scan's workers pending with `optOutNotApplied` on a fake node that reports `failed` (`helpers/fake-daemon.ts`), and test runs wait and then fail. NODE-047: the `info.optOut` reports with `networks` and the stale `applied`, and the events `node.optOutFailed`/`node.optOutApplied` |

## 9. Isolation, idempotency and flake avoidance

Isolation and idempotency:

1. Every test creates its own resources with `unique()` names inside its worker's tenant and deletes them
   at teardown (the `tasks` and `scans` fixtures do it for what they create); tests that change
   account-level state use `freshUser`. Tenants are deleted at worker teardown. No test deletes resources
   it did not create, and there is no global cleanup.
2. Never assert on global emptiness or global counts, not even within a tenant; filter lists by your own
   ids.
3. **Sign-in budget.** better-auth allows 10 `/sign-in/email` and 10 `/oauth2/register` requests per
   minute per client IP in every environment ([auth](auth.md) §2.7), and the whole suite reaches Traefik
   from one IP. better-auth's limiter is a fixed window that resets only after a quiet minute, so under the
   suite's continuous sign-ins any finite budget eventually blocks: the test stack multiplies the limits by
   `SCANTOR_AUTH_RATE_LIMIT_SCALE=10000` (§7.3), and `security/rate-limits.spec.ts` asserts the real limits
   on a throwaway orchestrator. Every sign-in (API, browser form, wrong-password attempts), passkey
   authentication and dynamic client registration still goes through `helpers/limiter.ts` (whose budgets
   scale the same way), and sessions, API keys and registered OAuth clients are reused per worker. A 429
   from `/api/auth/*` outside the rate-limit test is a test bug.
4. Shared platform objects (built-in node, `remote-1`, global settings) are read-only outside the `chaos`
   project. Node tests create their own (unjoined) nodes.
5. Containers created by tests use the prefix `scantor-test-` and label `scantor.test=true`; fixtures
   remove them and the runner cleanup removes leftovers.
6. Every run starts from a fresh stack (`compose down -v` + label sweep); only images and build cache
   survive in the cache volume.
7. Tests keep `workers ≤ 2` and `processes ≤ 2` unless they test scaling, so parallel scans fit the
   built-in node.
8. Groups are global, not per tenant, and a group space outlives the purge of its members. A test that needs a
   group creates its own with a `unique()` name (the authz seed: the run's prefix) and members from its own users,
   and removes the group with everything in it at teardown (`deleteGroupAndResources`, or a member moves the
   resources into a personal space first); it never asserts on the list of all groups and never uses another
   test's group.
9. The disclaimer page and the blocklist are master-wide singletons, and the parallel projects share one stack, so a
   per-file serial `describe` serializes nothing. Global setup publishes one fixed page (enabled, Markdown, with
   `{{optOutForm}}`); specs that change it hold `withDisclaimer` and leave it published with the form, and the states
   "not configured", "unpublished" and "first save" are tested on throwaway orchestrators (§8.6). Opt-out requests
   come from the real form through Traefik. In the parallel projects specs create only opt-outs that add no address
   coverage (domains under `*.example`, which do not resolve, or DNS-only domains) and refusals that create nothing;
   everything that opts out an address runs in the serial `optouts` project (§8.8). Every spec uses documentation
   targets only (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, 2001:db8::/32, AS64496–AS64511, `*.scantor.test`,
   `*.example`), varied by the worker index, never `172.17.0.1` or `*.scantor.localhost` (both refused anyway), and
   deletes what it created in `finally`. Fake daemons report an `applied` opt-out table with a revision above any real
   one, so they stay eligible whatever the blocklist.

Flake avoidance (agentor's pitfalls):

1. Select by role and accessible name (`getByRole('button', { name: 'Pause scan' })`), never by icon,
   button index or tooltip hover; use `exact: true` for prefixes ("Sign in" vs "Sign in with passkey") and
   scope to `getByRole('dialog')`.
2. No fixed sleeps. Use `expect.poll`, auto-waiting locators, `page.waitForResponse`, or `wait` on the
   API. Polled pages have a "Refresh" button; tests click it instead of waiting for an interval longer than
   the expect timeout.
3. Waits have explicit timeouts sized to the operation (UI assertions 10 s, builds 120 s, scans per test);
   helpers throw with diagnostic state (scan conditions, worker states) on timeout.
4. Counts come from `aggregateAnalyses`, not from `stats` hints.
5. Every API context sends `Origin`; storage states are created through the API (no UI login in setup).
6. The DinD netlink race: every container the inner dockerd creates adds interfaces to the runner's network
   namespace, and Chromium aborts its requests in flight with `net::ERR_NETWORK_CHANGED` when an address
   appears. Phase 1a keeps IPv6 link-local addresses off those interfaces; navigation still retries, and only
   on that error (`gotoWithRetry`).
7. Passkey tests run on the HTTPS origin with the CA trusted by Chromium; conditional mediation is
   skipped under webdriver by the app itself.
8. `shm_size: 2gb`; videos at 1920×1080; traces and screenshots retained on failure.
9. The runner never runs `docker network prune`/`volume prune`; dnsmasq never combines `no-resolv` with
   `resolv-file`; `filter-AAAA` avoids IPv6 timeouts; image builds retry.
10. The Playwright image tag equals the exact `@playwright/test` version; `node_modules` never comes from
    the host.
11. The UI never uses native dialogs, so tests never handle `dialog` events.
12. Colors are compared after normalization (production builds minify hex values).
13. Retries are 0 locally; CI allows one retry for diagnostics but fails on flaky tests.
14. RabbitMQ management statistics lag by seconds and omit a new queue's counts until their first collection,
    so helpers never read a missing count as 0 (`statsReported` in `helpers/api-scans-broker.ts`). A check of
    what a queue holds reads the broker itself (`innerDocker.rabbitmqQueues()`, rabbitmqctl), which knows a new
    queue's counts at once; only the delayed count needs the management API. Both views of a quorum queue refresh
    on its 5 s tick, so neither samples a busy queue more finely: the ready count of a scan whose runners keep up
    with its scheduler can go from a refill to nearly empty and back between two ticks. A test that must see the
    queue fill makes the runners slower than the scheduler (`e2e/backpressure.spec.ts` starts with one process
    slot) instead of hoping a snapshot lands on a peak.
15. A container's address on a Docker network is not stable: while it is stopped (`docker restart` included)
    another container can take it, and the restarted one gets a new address. Helpers that reach a container by
    IP read it again after a restart (`ThrowawayOrchestrator.restart()`); otherwise the test talks to another
    test's container.
16. A worker's lifecycle and its results travel separately: the runtime exits once the broker confirmed a result,
    and the ingestor writes it up to a flush interval later. After a worker drained, exited or stopped, wait for
    the analysis document (`waitForAnalysis`) instead of reading it once.
17. dockerd can lose the attached output of a container that exits within milliseconds (`copy stream failed …
    reading from a closed fifo` in `/var/log/dockerd.log` of the runner; the CLI still exits 0). Helpers that run
    such a container for its output (`runScantorShell`) redirect the script's output into files and copy them
    out with `docker cp` after the container exited.
18. The `ui` workers never use Node's `fetch` (undici), so `ui` specs check MCP with `rawMcp` (Playwright's own
    HTTP client), never with an MCP SDK client. Twice an idle connection of an SDK client in a `ui` worker ended
    with an `InformationalError` "socket idle timeout" that reached the worker uncaught and failed its next test,
    although every step of that test passed. The `mcp` project covers the SDK clients. ESLint enforces the rule
    for `tests/ui/` (no global `fetch`, no SDK client or helper that connects one).
19. **DNS tests.** Never assert query counts at upstream or fixture servers in end-to-end specs (retries, two
    resolvers sharing the gateway during a replacement, and Docker's own retries make them unstable), and never
    compare resolver stats across a replacement (a new resolver starts its counters and cache from zero). After a
    `dns.*` override wait for the new spec hash in `info.resolver.spec` and for the old resolver container to be
    gone. A test that breaks resolution and repairs it waits more than 5 s, the failure cache of the resolver.
    The node resolvers of the built-in node and of `remote-1` are shared: a spec reads them, and only the chaos
    project restarts them or changes their overrides (rule 4); everything else runs on throwaway DinD nodes or
    a `FakeNode`. Every resolver's spec includes the opted-out domains, so each change of the domain list replaces
    the resolver of every node, and a new node replaces its first resolver once it knows the list: a spec that
    changes the list holds it shared (`withDomainListChange`, the `optOuts` fixture), a spec that relies on a
    resolver's spec hash, container or probe answer holds it quiet (`quietDomainListFixture`) and reads the resolver
    with `settledResolver` (report, only container and list agree).
20. The stack's orchestrator trusts every address that `cloudflared` resolves to on a network it is attached to
    (outside `scantor-sandbox` and `scantor-scripts`) as the tunnel's peer, and Docker's DNS answers the name from
    the first of its networks that has it, which can be `scantor-sandbox` before `scantor-tunnel`. A container with
    the alias `cloudflared` on `scantor-sandbox` or `scantor-scripts` therefore takes the name over from the stand-in
    and breaks the tunnel for every other spec: only the serial chaos project impersonates it (§8.7), never a spec
    that runs beside others, and never on `scantor` or `scantor-tunnel`, which would make the stack trust a test
    container. Misdirected tunnel requests are logged once a minute per kind, so a test
    that looks for that warning reads the log from a minute before its own requests.
21. `/dl` allows 60 failed requests (404, 410) a minute per client network, and the whole suite reaches it from the
    runner's one network, so the budget is shared: a spec provokes only the 404s and 410s it asserts, and requests
    `/dl` through `fetchExportObject`, `presignedExportUrl` or `dlRequest` (`helpers/parquet.ts`), which wait out a
    429 once. The limiter itself is a vitest case (`test/services/exports/link-route.test.ts`).

## 10. `FEATURES.md` and `TESTS.md`

`tests/FEATURES.md` is the hand-written, canonical inventory of user-visible behaviour and drives coverage:

- Areas are sections `## <AREA>. <Title>` (`SCAN`, `UI-SCAN`, …: uppercase words joined by `-`), each with a
  line linking the `docs/` sections that document the mechanisms.
- Each feature is exactly one line `- **<AREA>-<NNN>** [<surfaces>] <behaviour>`: a three-digit id within its
  area, the surfaces that exercise it (`api`, `ui`, `cli`, `mcp`, `e2e`, `authz`, `security`, `chaos`), and the
  observable behaviour in present tense, including validation and error paths ("Starting a scan above the
  confirmation threshold without `confirm` returns 422 `confirmationRequired`"). It describes behaviour, not
  internals.
- Ids are stable: a new feature takes the next free number of its area, and the id of a removed feature is never
  reused (the gap stays).
- Every id must be covered by at least one Playwright test tag (`{ tag: ['@SCAN-012'] }`); tags in that shape
  must reference existing ids. Behaviour that only Go or vitest unit tests can reach is not listed (§4).

`tests/TESTS.md` has a short hand-written preamble (how to run: a pointer to this document, no duplicated
runbook) and a generated index between `<!-- BEGIN GENERATED: test-index -->` and
`<!-- END GENERATED: test-index -->`:

- per project: spec files, their top-level `describe` titles and test counts;
- per FEATURES.md id: a one-line summary and the tests that cover it;
- uncovered ids and unknown tags (the `--check` mode fails on either);
- unit suites by location, without counts: the packages of the root Go module with tests (as `go test ./...`
  finds them, `tests/docker/fixtures` included), vitest files, connector test directories (`connectors/go` is a
  module of its own).

`just test-index` runs `tests/scripts/test-index.mjs` in the Playwright image: it calls
`npx playwright test --list --reporter=json` (no stack needed) and parses FEATURES.md, failing on a line that
breaks its format (a malformed feature line, a duplicate id, an id outside its area's section, an unknown
surface). Listing loads every spec and helper, and those are written for the runner (Linux procfs, `/src`,
`/run/scantor-test`), so the script refuses to run outside a Linux container and names `just test-index`
instead; inside the test runner (`docker exec scantor-test-runner node scripts/test-index.mjs --check`) it
works too. No document anywhere (README, CLAUDE.md, docs, FEATURES.md) contains hand-kept test or feature
counts. CI runs `just test-index --check`.

Groups and spaces have two areas of their own: `GROUP` for the behaviour of groups, spaces, qualified names and
moves through the API, the CLI, MCP, end-to-end scans and the security specs, and `UI-GROUP` for the dashboard's
group filter, selects, badges and move dialogs. The admin pages of groups stay in `UI-ADMIN`, and the matrix's group
principals in `AUTHZ`; lines of a resource kind's own area that spoke of "the caller's own" resources are
reworded for spaces where they stay.

Responsible scanning has four areas: `DISC` (the disclaimer page: settings, preview, the listener's host, path,
header, form and limit rules, the page through the tunnel, `getInstanceInfo.disclaimer`), `OPTOUT` (the opt-out list
and its enforcement: the admin API and MCP with their bounds, the requests, the refresh with its DNS and RIPEstat
fakes, the nodes' tables and errno 113, DNS refusal, the strict gates, the notification), `UI-DISC` and `UI-OPTOUT`
(the two admin pages). Lines of existing areas cover the cross-cutting parts: `NODE` (the `info.optOut` report and
its events), `PLACE` (`optOutNotApplied`), `RT`, `CONN`, `TRUN`, `BRUN` and `DEV` (the disclaimer URL in task code),
`MCP`, `CLI`, `PLAT` (the four metrics), `TUNNEL` (cloudflared with only a disclaimer URL), `OPS` (compose) and
`SEC` (the netpol helper).

Every change that adds or changes behaviour updates FEATURES.md, adds or adjusts tagged tests and
regenerates the index in the same commit ([development](development.md) §13).

## 11. Static checks run with tests

- `tests/scripts/check-terms.mjs` (part of `just lint`, dependency-free): fails when user-facing strings in
  `orchestrator/app/**/*.vue`, `docs/guide/*.md` and `README.md` use a curated list of forbidden terms from
  [architecture](architecture.md) §2 ("replica" except MongoDB's "replica set", "concurrency", "dry run",
  "campaign", "control plane", "head node", "scan template", "worker machine", "scan token", "external URL" and
  "external origin", which must be "tunnel URL", and for responsible scanning "disclaimer template", "blacklist",
  "abuse page" and "opt-out landing page" or "opt-out info page", which must be "disclaimer content", "blocklist" or
  "opt-out list", and "disclaimer page"; the patterns are narrow, so scanning prose such as "the landing page of an
  origin" stays allowed). Code is exempt:
  comments, fenced code blocks and inline code spans, identifiers (camelCase, snake_case) and env variable
  names.
- `tests/scripts/lint-compose.mjs` (`just lint-compose`, part of `just lint`) parses the compose files
  and fails when the infrastructure services (`data-init`, `mongo`, `rabbitmq`, `rustfs`, `registry`,
  `mongo-express`, `traefik`, `cloudflared`) differ between `docker-compose.dev.yml` and
  `docker-compose.prod.yml`, when either publishes a port other than Traefik's and the registry's, when the
  overlay `docker-compose.ports.yml` sets anything but `ports` of services of the production file, or when a
  compose rule of [security](security.md) is broken: Traefik `exposedbydefault=false`, the compose-project constraint
  and `api.insecure=false`; admin GUIs and MongoDB published only on `SCANTOR_ADMIN_BIND_ADDRESS`; the
  MongoDB TCP router only with `SCANTOR_EXPOSE_MONGO`; mongo-express read-only; `mongod --noscripting` and
  `--slowOpSampleRate 0`; RabbitMQ with the management plugin only (`RABBITMQ_ENABLED_PLUGINS`);
  memory limits on the orchestrator, mongo and rabbitmq; the orchestrator never mounts
  `scantor-workspaces`; no variable default anywhere (every `docker-compose.*.yml` and
  `tests/docker/stack.tests.yml`) except the image prefix fallback (an alternative value `${VAR:+…}` is
  no default); the orchestrator and Traefik get
  `env_file: .env`; mongo and rabbitmq run as their own users and mongo, rabbitmq and rustfs wait for
  `data-init` (`service_completed_successfully`), which mounts their `SCANTOR_*_DATA` locations; every
  service of every compose file defines an enabled healthcheck, except a one-shot service (`restart: "no"`,
  every dependent waits for `service_completed_successfully`). `cloudflared` ([deployment](deployment.md) §4.10,
  [security](security.md) TUN-6) must exist in both files with exactly the profile `cloudflare-tunnel`, join only
  the network `scantor-tunnel` (a plain bridge named `scantor-tunnel`, not internal, which the orchestrator joins and
  no other service, the stand-in `tunnel` of the test stack override aside), bind its metrics and `/ready` to `--metrics 127.0.0.1:20241` in both its command and its
  healthcheck, get its token only as `TUNNEL_TOKEN=${SCANTOR_CLOUDFLARE_TUNNEL_TOKEN}` in its `environment` (never
  `--token` on the command line, no `env_file`) and publish no ports, also not through `docker-compose.ports.yml`. In both
  files the orchestrator's attachment to `scantor` has a `gw_priority` of at least 1 and above its other networks (its
  default route never crosses
  the opt-out table of `scantor-sandbox`, [deployment](deployment.md) §4.1), and the router `scantor-disclaimer`
  targets port 3002.
- `tests/scripts/lint-env.mjs` (part of `just lint`, dependency-free) fails when a `SCANTOR_*` variable read
  by code (the Go `LoadConfig`s in `internal/*/config.go` and direct `Getenv`/`LookupEnv` calls,
  `server/utils/config.ts`, compose interpolations including `tests/docker/stack.tests.yml`, recipes,
  `tests/docker/stack.env` and `tests/helpers/env.ts`) is missing from `.env.example`,
  when a non-empty default of a variable whose name contains `PASSWORD` or `SECRET` does not end in
  `-insecure-dev` (empty defaults such as `SCANTOR_ADMIN_PASSWORD` pass; `SCANTOR_S3_ACCESS_KEY` is not a
  secret), or when a shipped value breaks a secure default:
  loopback `SCANTOR_BIND_ADDRESS` and `SCANTOR_ADMIN_BIND_ADDRESS`, `SCANTOR_NODE_DIND=disabled` and
  `SCANTOR_BUILTIN_NODE_DIND=disabled` ([security](security.md) PRIV-1), `SCANTOR_MONGO_EXPRESS_READONLY=true`
  (GUI-4), `SCANTOR_EXPOSE_MONGO=false`, `SCANTOR_ALLOW_UNISOLATED_NETWORKS=false`, `SCANTOR_NODE_EGRESS_DENY` covering `169.254.0.0/16` and
  `fd00:ec2::254/128`, and the first-initialisation note on the database root passwords. Variables that are
  not configuration form an exact allowlist and must never appear in `.env.example` (the check fails in both
  directions): the internal contract variables of [architecture](architecture.md) §10
  (`SCANTOR_WORKER_TOKEN`, `SCANTOR_DIND`, `SCANTOR_REGISTRY_PUSH_PASSWORD`, `SCANTOR_SCRIPT_TOKEN`), the
  base-image ENV contract (`SCANTOR_LANGUAGE`, `SCANTOR_CONNECTOR_CMD`, `SCANTOR_CHECK_CMD`, `SCANTOR_DEBUG_CMD`,
  `SCANTOR_DEBUG_PORT`, `SCANTOR_SCRIPT_CMD`) and the connector protocol variables of [protocol](protocol.md)
  (`SCANTOR_PROTOCOL_IN_FD`, `SCANTOR_PROTOCOL_OUT_FD`, `SCANTOR_PROTOCOL_VERSIONS`,
  `SCANTOR_PROCESS_INDEX`). A secure default of responsible scanning is pinned as well: `SCANTOR_OPT_OUT_ENFORCEMENT` ships as
  `strict` ([security](security.md) OPT-8; `security/env-example.spec.ts` mirrors it). `SCANTOR_DISCLAIMER_URL` is
  configuration (read by the orchestrator, the CLI and the runtime), never an internal contract variable, although the
  runtime also sets it for connector processes.
- `tests/scripts/*.test.mjs` (part of `just lint`, `node --test`, dependency-free) unit-test the scripts'
  pure functions, for example the container check of `test-index.mjs`, and `helpers/file-lock.ts` (imported as
  TypeScript through Node's type stripping: exclusive holders, the token rule of a release, takeover of a stale lock
  or one whose holder died, the heartbeat, the exit cleanup, and that no other helper creates a lock file itself).
- `authz/openapi-lint.spec.ts` (§8.5) enforces the OpenAPI extensions at runtime.

## 12. CI workflow (`.github/workflows/test.yml`)

Triggers: `push` to `main` and `pull_request` (all branches). `concurrency: test-${{ github.ref }}` with
`cancel-in-progress: true` for pull requests, so the runs on `main` finish in push order. Every job calls the
same `just` recipes developers run.

| Job | Runs on | Steps |
|---|---|---|
| `static` | `ubuntu-latest` | `actions/checkout@v7`, `extractions/setup-just@v4` (just 1.59.0), `just lint`, `just typecheck`, `just docs --check`, `just test-index --check` |
| `unit` | `ubuntu-latest`, matrix `suite: [go, go-integration, orchestrator, orchestrator-integration, connectors, conformance]` | checkout, setup-just, `docker/setup-buildx-action@v4`, `just test-<suite>`; for `go-integration` first the dev-tagged `scantor` and base images (`docker/bake-action`, `load: true`, reading the GHA cache, with the same `COMMIT` as the `e2e-images` job) and the service images `rabbitmq:4.4-management` and `registry:3.1.2` (each pull with up to three attempts, like the recipe's own pulls of missing images), for `orchestrator-integration` the same way the `scantor` image the recipe bakes |
| `e2e-images` | `ubuntu-latest`, `timeout-minutes: 60` | checkout; free disk space (`.github/scripts/free-disk-space.sh`: removes the preinstalled .NET, Android, GHC, CodeQL, Boost and Swift toolchains and images and moves Docker's `data-root` to `/mnt` when that disk has more room); setup-buildx; build the `test` bake group and `test-runner` with `docker/bake-action` (no output, `cache-from/to: type=gha` per target, `COMMIT` = `git rev-parse --short HEAD` like the justfile's `bake`), so the e2e groups only read the cache |
| `e2e` | `ubuntu-latest`, `needs: e2e-images`, `timeout-minutes: 120`, matrix of groups (`fail-fast: false`): `api` (`--project=api --project=authz --project=security --project=mcp`), `e2e` (`--project=e2e`), `ui` (`--project=ui`), `optouts` (`--project=optouts --no-deps`), `chaos` (`--project=chaos --no-deps`) | checkout; free disk space; setup-just, setup-buildx; the same bake with `load: true` reading the cache; `just test-images-save` (writes `.test-images/*.tar`), `SCANTOR_TEST_IMAGES_DIR=/src/.test-images SCANTOR_TEST_WORKERS=4 CI=true just test-e2e <group args>`; on failure or cancellation upload `tests/playwright-report` and `tests/test-results` (with the stack's logs in `stack-logs/` when Playwright failed, §7.4) as `playwright-report-<group>` with `actions/upload-artifact@v7` (7 days) |
| `latest` | `ubuntu-latest`, pushes to `main` only, `needs` `static`, `unit` and `e2e`; permissions `actions: read`, `packages: write` | `gh run list --workflow images.yml --commit <sha>` and `gh run watch` until the commit's image run ends; on success `docker buildx imagetools create -t …:latest …:sha-<short>` for the six platform images; a run cancelled by a newer push leaves `latest` alone (a notice), any other failure fails the job. `latest`, the shipped `SCANTOR_IMAGE_TAG`, therefore never names images whose tests did not pass ([development](development.md) §14) |

The privileged DinD runner works on GitHub-hosted Linux runners. Images are built on the CI host (with
the GitHub Actions cache) and loaded into the runner because the runner's cache volume does not survive
between CI runs; the runner image is baked by the same step with the build arguments of the justfile's
`bake` (`IMAGE_PREFIX`, `IMAGE_TAG` and `VERSION` are the bake defaults, `COMMIT` is set from `git rev-parse
--short HEAD`), so `just test-e2e` finds it in the builder's cache instead of rebuilding and re-exporting
it, and the pinned third-party images are pulled inside the runner on every CI run (§7.4 phase 8,
retried). The images, their tarballs, the runner's volume and the suite's task images need about 40 GB,
more than a hosted runner's root disk has free by default.

Each e2e group boots its own fresh stack on its own runner, a hosted `ubuntu-latest` runner of the public
repository with 4 CPUs and 16 GB, and runs one worker per CPU. The whole suite on a single runner, with its
serial `chaos` project at the end, outlasted the job limit; the groups run in parallel, so the e2e stage takes as
long as its slowest group. The groups name their projects instead of using Playwright's `--shard`, which splits
only the top-level projects and runs every dependency project in full in each shard: `chaos` depends on all other
projects, so every shard would repeat everything but `chaos`. `chaos` and `optouts` run `--no-deps`; their
dependencies only order them after the projects they would disturb on a shared stack. On CI only the retry of a failed test records a
video (§7.5): encoding a 1080p video of every UI test kept the runner's CPUs busy, and closing a context waits
for the encoder, so the context teardowns outlasted the test timeout. A pull request is mergeable only when every
job passes.

## 13. Writing a new test (checklist)

1. Add or update the behaviour in `tests/FEATURES.md`.
2. Pick the project by what the test needs (API only → `api`; browser → `ui`; real scans → `e2e`;
   breaks shared infrastructure → `chaos`).
3. Import `test`/`expect` from `fixtures.ts`; use the `user`/`api`/`page` fixtures (the worker's tenant),
   or `freshUser` when the test changes account-level state; create everything you need with `unique()`
   names; never touch shared objects; never sign in or register an OAuth client without the limiter.
4. Tag the test with its FEATURES.md ids.
5. For a new API operation: add its entries to `authz/requests.ts`; for a new MCP tool: update the
   expected tool set in `mcp/tools.spec.ts`. An operation below a prefix the tunnel refuses needs nothing more: the
   matrix's tunnel case reads them from the document.
6. For behaviour of the tunnel URL use the stack's stand-in Cloudflare Tunnel (§7.3) through `helpers/tunnel.ts`
   (`newTunnelContext`, `tunnelSession`, and `writeTunnelState` for pages); sessions are host-only, so a test that
   uses both origins signs in on each, through the limiter.
7. Run the file with `just test-exec <file>` against a stack kept alive with `just test-up` (remove it with
   `just test-down`); then `just test-index`.

## 14. Decisions

1. **Per-worker tenants plus on-demand fresh users** (created by admin, purged at worker or test
   teardown) are the isolation and cleanup mechanism, with unique names and fixture-owned deletion inside a
   tenant. Per-test users would need one sign-in per test, which better-auth's fixed per-IP limit
   (10/min, [auth](auth.md) §2.7) does not allow; a cross-worker limiter keeps the suite under it.
2. **The inner stack is the real `docker-compose.prod.yml`** plus a test override, started with its
   project directory set to the generated test files (`.env`, Traefik's dynamic TLS config); the suite
   runs through Traefik on one HTTPS origin with a trusted test CA. No TLS verification is disabled.
3. **DNS for `*.scantor.localhost` resolves to the runner's docker0 address** through dnsmasq, which the
   inner dockerd uses as its DNS; Traefik publishes on all runner addresses. One URL set works for the
   browser, the runner, master workers and the simulated remote node's workers.
4. **The CLI's local mode honours `SCANTOR_TRANCO_URL`, `SCANTOR_CRUX_URL` and `SCANTOR_CRUX_CACHE_URL`** so the scaffold matrix and
   `dev run` can use fixture data sources ([architecture](architecture.md) §10, [tasks](tasks.md) §11.4).
5. **The simulated remote node is one `docker:29.9-dind` service running the node daemon inside it**
   (pool `remote`), joined with the exact `dockerRun` command of `createNode`, so the join snippet, pulls
   through the public registry host, TLS with the test CA and the public endpoint profile are exercised for
   real, and the daemon's self-inspection (netpol helper, free disk) works as on a real host.
6. **Orchestrator unit tests with vitest** for pure server logic, alongside Go and connector unit tests.
7. **Conformance runs through real task builds** (hidden `scantor conformance`), so the harness needs no
   per-language build logic.
8. **Images are defined once in `docker-bake.hcl`** (used by `just`, the runner and CI).
9. **CI retries once but fails on flaky tests**; local runs never retry.
10. **The authz matrix needs a parameter value and a request factory for every operation that takes
    them**, enforced by the matrix itself; its seed runs once as a Playwright setup project.
11. **Corpora are shared data files** consumed by Go/vitest unit tests (fast, exhaustive) and by e2e specs
    (one sample per rule through the real server).
12. **Compose and `.env.example` rules are static scripts** run by `just lint` (they need no stack and fail
    in the fastest CI job); `security/compose-lint.spec.ts` and `security/env-example.spec.ts` only wrap
    them.
13. **Security specs live in `tests/security/`** under the names [security](security.md) cites; behaviour
    that needs a fresh or differently configured orchestrator (setup token, startup guard, sign-in rate
    limit) runs against throwaway orchestrator containers, never against the shared stack.
14. **Script runs are tested on the real stack with short limits** (`SCANTOR_SCRIPT_RUN_*` in
    `tests/docker/stack.env`), and requests that must come from the scripts network are sent from a throwaway
    container attached to `scantor-scripts` (label `scantor.test=true`), because the script runtime API answers
    no other peer.
15. **The remote node's Docker-in-Docker is the bundle recipient** (`tests/e2e/bundles.spec.ts`): a bundle is
    downloaded through its presigned URL and loaded and run in `scantor-remote-node`, a separate Docker daemon on
    its own network, where a bundle run has no stack service, volume or credential at hand (and BRUN-009 runs
    under `--network none`), so the specs prove that a bundle needs nothing but Docker.
16. **A Traefik stand-in plays the Cloudflare Tunnel** (§7.3): the real `cloudflared` needs a Cloudflare account,
    a token and the internet, so the suite cannot run it. What the orchestrator checks is only the peer that
    resolves as `cloudflared` on `scantor-tunnel`, the `Host` and the appended `X-Forwarded-For`, and a proxy with that
    network alias reproduces all three; the stack's own Traefik image costs no pull, and the real service's compose
    rules are covered by `lint-compose` (§11).
17. **Tests own their groups**: a group is a global object whose space outlives the purge of its members by design
    ([data model](data-model.md) §5), so the per-worker tenant teardown cannot clean it. Each test (and the authz
    seed, by its run prefix) creates and deletes its groups itself, instead of a shared per-worker group whose
    leftovers would couple the tests of a worker.
18. **Master-wide singletons get a lock, address coverage a serial project** (§8.8, §9): the disclaimer page is one
    document per master, so global setup publishes one fixed page that every spec may rely on and the specs that edit
    it serialize through `withDisclaimer` across processes; states the shared stack must never be in (no URL,
    unpublished, the first save, the shipped submission limit with 1000 pending requests) run on throwaway
    orchestrators. An opt-out that covers addresses changes placement for every node, so such specs run in their own
    serial project after the parallel ones, with a CI group of their own; the parallel projects use domain opt-outs that
    add no coverage. Fake daemons report an `applied` table with a very high revision, so they never become the reason
    a scan waits. Enforcement is proven without timing (errno 113 per container and the rule's counter, then the
    element's absence after the removal), because the kernel rate-limits ICMP errors and a CI network may answer
    TEST-NET addresses itself.

## 15. Future extensions

| Extension | How the design accommodates it |
|---|---|
| Load and soak tests (millions of analyses) | `helpers/scans.ts` and the `power`-style example scale with parameters; a separate opt-in project with its own timeouts can reuse the stack. |
| Multi-replica orchestrator tests | the stack override can add a second orchestrator service with `SCANTOR_COMPONENTS` split; the chaos project already kills and restarts components. |
| STS S3 credentials, multipart > 5 GiB | `files.spec.ts` gains cases behind the `uploads.mode` the bootstrap reports. |
| Cron / recurring scans | a `schedules` API spec and UI spec; the authz matrix covers new operations automatically. |
| Multi-arch builds | an arm64 CI runner variant of the `e2e` job; placement tests already assert architecture filtering. |
| More languages and templates | conformance, scaffold matrix and examples are driven by `languages.json`, `schemas/templates/` and `tasks/`. |
| Stack variants (no Traefik, external registry) | `stack.tests.yml` can be combined with variant overrides selected by an env variable, with variant-specific specs skipping themselves. |
| Visual regression | Playwright screenshots with `toHaveScreenshot` on stable pages (theme, empty states). |
| Nightly no-cache rebuild + full suite | a scheduled workflow calling the same recipes with `--no-cache`. |
