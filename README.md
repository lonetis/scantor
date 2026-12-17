<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/readme/scantor-readme-dark.svg">
    <img alt="scantor" src="brand/readme/scantor-readme-light.svg" width="560">
  </picture>
</h1>

scantor is a self-hosted platform that runs your own scanning tasks at large scale on many machines,
including machines behind firewalls. You write a task in Python, TypeScript, JavaScript or Go, with typed
configs and a typed result. You test it and publish it as an immutable revision, then start scans that fan
out into millions of analyses across your nodes. Results are inspected, queried and exported through the
web UI, the `scantor` CLI, the REST API or an LLM agent over MCP, and evaluated at any size by your own
Python scripts.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/web-ui-dark.png">
    <img alt="The scan page of the scantor web UI: progress, analysis counters, settings and configs of a finished scan" src="docs/screenshots/web-ui-light.png">
  </picture>
</p>

## Features

- **Tasks in four languages**: Python (pydantic), TypeScript and JavaScript (zod), Go (structs). Configs
  and results are typed, validated and rendered as forms in the UI. Each task builds into its own Docker
  image, so any dependency or system package works.
- **Templates**: ready-made schedules for single runs, lists and uploaded files, integer ranges,
  repetitions, the Tranco top lists, the Chrome UX Report (CrUX, up to every one of its ~18 million
  origins) and CIDR ranges. Use them as they are or wrap them to filter and extend them.
- **Three ways to author**: a browser editor (VS Code in the browser), the CLI with your own editor and
  local Docker, or an LLM agent through the built-in MCP server.
- **Test before you publish**: test runs on the platform or locally, immutable numbered revisions
  (`echo@3`), and every publish check (manifest, Dockerfile policy, type check) available locally.
- **Scale out**: workers run on the master and on any number of remote nodes. Nodes connect outbound
  only, so they work behind NAT and firewalls. Pools and labels choose where a scan runs, and admins can keep
  a number of a scan's workers on chosen nodes (node allocations) or cap them per node. Every node runs
  its own DNS resolver with one cache for all its workers, resolving through upstream servers or
  iteratively from the root servers, and admins can adjust a running node's worker limit, worker settings
  and DNS from the web UI, the CLI or an agent. The node canvas of the web UI draws the master and every node
  with its live CPU, memory, disk and network load and its workers by scan, and its cards cordon, edit and
  allocate scans to their nodes; each node's page charts its load over the last day.
- **Live control**: pause, resume, scale workers and processes while a scan runs, cancel, retry failed
  analyses, restart.
- **Robust execution**: retries with backoff, per-analysis timeouts, crash recovery, a circuit breaker
  that pauses failing scans, and conditions that explain why a scan is not progressing.
- **Results**: typed results with file attachments, MongoDB queries and aggregations over a scan's
  analyses, JSONL, CSV and Parquet exports. A parquet export holds typed tables for DuckDB, Polars or pandas and
  download lists of the files of its analyses, which one wget, aria2c or `scantor exports download` command
  fetches.
- **Scripts**: evaluate the results and files of your scans with Python scripts that run on the master,
  edited like tasks but without revisions. A script streams typed analyses, reads their files in
  parallel threads and processes, stores output files such as CSV reports and returns a summary. Runs
  can last days, report progress and resume from checkpoints; sample runs try a new script on a few
  analyses first.
- **Bundles**: share a revision as one file that anyone with Docker can run without the platform: the
  schedule and every analysis run in one container and write plain result files.
- **Push notifications**: get a [ntfy](https://ntfy.sh) push on your phone or desktop when a scan
  finishes, the platform pauses it, an error condition appears, a revision build ends or a script run
  completes or fails; each user picks their own topic on the account page, and admins can also follow
  node availability.
- **Multi-user and groups**: accounts with passkeys, API keys, per-user isolation and an admin area for
  users, groups and nodes. Admins put users into groups whose members share tasks, scripts, scans, uploads and
  git credentials; every member's browser editor shows the group's folders next to their own, and each of these
  can move between a group and your personal space.
- **Responsible scanning**: a public disclaimer page at its own host name tells the operators of scanned hosts
  who scans them and takes their opt-out requests. Admins review the requests and keep an opt-out list of
  addresses, ranges, domains and AS numbers, which they can export and import into another master; every node
  rejects its workers' connections to them in a firewall table and refuses their domains in its DNS resolver, and
  task code puts the page's URL into its User-Agent.
- **Self-hosted with Docker Compose**: prebuilt images on GHCR, optional Traefik with automatic
  wildcard TLS, and an optional Cloudflare Tunnel that serves the web UI, the API and the MCP server at a
  second URL without an open port, for example for claude.ai.

## Getting Started

### Configuration

All configuration is done through environment variables in `.env`. Every variable, its default and how to
obtain secrets and tokens are documented in [`.env.example`](.env.example). Create `.env` with:

```sh
just init
```

`just init` copies `.env.example` to `.env` (or adds the variables that `.env` lacks) and replaces every
`-insecure-dev` secret with a random value. Without `just`, copy the file and replace each `-insecure-dev`
value with the output of `openssl rand -hex 24`.

### Development Setup

Requirements: Docker Engine 29 or newer with the buildx plugin and the compose plugin 2.33 or newer, and
[just](https://github.com/casey/just). No other toolchain is needed on the host.

```sh
just up        # build every image from source and start docker-compose.dev.yml
just logs      # follow the logs (just logs orchestrator for one service)
just down      # stop the stack; data volumes are kept
```

`just up` prints the dashboard URL (`http://localhost:3000`), the editor URL and a one-time setup link
for the first admin account. The dev stack in [`docker-compose.dev.yml`](docker-compose.dev.yml)
hot-reloads the web app; `just up` again picks up changes to the Go code. `just --list` shows all
recipes.

The repository also has a [devcontainer](.devcontainer/devcontainer.json) with the complete toolchain and
its own Docker daemon, so the same recipes work inside it.

### Production Setup

Requirements: a Linux host (amd64 or arm64) with Docker Engine 29 or newer and the compose plugin 2.33 or newer.
[`docker-compose.prod.yml`](docker-compose.prod.yml) pulls prebuilt images from GHCR; nothing is built on
the host.

```sh
git clone https://github.com/lonetis/scantor.git && cd scantor
just init                     # creates .env with random secrets
$EDITOR .env                  # URLs, SCANTOR_IMAGE_TAG=<version>, optionally the first admin
docker compose pull
docker compose up -d
docker compose logs orchestrator | grep /setup   # first-admin link
```

`just prod-up` runs `init`, `pull` and `up -d` in one go. To update, run `git pull` and `just init`
(which adds new variables), then `pull` and `up -d` again. `COMPOSE_FILE` in `.env` selects the compose
files: by default the production file plus [`docker-compose.ports.yml`](docker-compose.ports.yml) with the
direct host ports of the dashboard, AMQP, S3 and the admin tools.

**TLS with Traefik (recommended for public deployments).** Set `COMPOSE_PROFILES=traefik` and follow the
"TRAEFIK & TLS" section of `.env.example`: a domain with DNS records for `<domain>` and `*.<domain>`, a
wildcard certificate from Let's Encrypt through the DNS-01 challenge (Cloudflare by default, with an API
token; other DNS providers work too) and `https` URLs. Every public endpoint is then served on port 443, and
`COMPOSE_FILE=docker-compose.prod.yml` closes the direct ports.
A deployment that is reachable from the network refuses to start while any secret still has its
insecure development value.

**Cloudflare Tunnel.** To reach the web UI, the API and the MCP server from outside without opening a port,
for example from claude.ai or through a firewall that allows outbound port 7844, add `cloudflare-tunnel` to
`COMPOSE_PROFILES` in `.env` and follow the "CLOUDFLARE TUNNEL" section of `.env.example`: create a tunnel in the
Cloudflare dashboard, route its hostname to `http://orchestrator:3000` (never to Traefik) and set
`SCANTOR_TUNNEL_URL` and `SCANTOR_CLOUDFLARE_TUNNEL_TOKEN`. The tunnel URL serves only the web UI, the API and the
MCP server; the browser editor, file downloads (including those of `scantor dev run --remote`), the admin tools and
nodes keep using the public URL. It works with or without Traefik. A second route of the tunnel, from the host of
the disclaimer page to `http://orchestrator:3002`, serves that page too; with only that route `SCANTOR_TUNNEL_URL` may
stay empty.

**Rootless Docker.** A host where you have only a rootless Docker daemon works with `.env` settings alone:
the daemon socket (`SCANTOR_DOCKER_SOCKET`), unprivileged Traefik ports and, without the `br_netfilter` kernel
module, `SCANTOR_ALLOW_UNISOLATED_NETWORKS=true`. The "DOCKER HOST" section of `.env.example` lists them. The
built-in node's DNS resolver also needs RootlessKit without `--detach-netns`
(`DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false` for the user's `docker.service`); otherwise its workers use
Docker's DNS, and the built-in node cannot apply the opt-out list (with strict enforcement it then gets no workers
while addresses are opted out).

**Disclaimer page and opt-outs.** To tell the operators of scanned hosts who scans them, set
`SCANTOR_DISCLAIMER_URL` (with Traefik `https://disclaimer.<domain>` and `SCANTOR_TRUST_PROXY=true`, or a host of a
second tunnel route), then write and enable the page under **Admin → Disclaimer**; its opt-out requests arrive under
**Admin → Opt-outs**. The "DISCLAIMER PAGE & OPT-OUTS" section of `.env.example` lists the settings, and the
[responsible scanning](docs/guide/responsible-scanning.md) guide covers the page, the review and the enforcement.

**Data locations.** By default every service keeps its data in a named Docker volume. To store a service's
data elsewhere, for example MongoDB on one disk and RabbitMQ on another, set its variable in the "DATA LOCATIONS"
section of `.env.example` to a host directory. Each service is configured on its own.

**Remote nodes.** Any Docker host can add capacity. As an admin, create a node under **Admin → Nodes**
(or with `scantor nodes create <name>`) and run the `docker run` command it shows on the node host. The
node connects outbound over HTTPS and needs no open ports; its DNS resolver also needs outbound DNS, without
which its workers use the host's own DNS. See [remote nodes](docs/guide/remote-nodes.md) for TLS,
private networks, pools, name resolution, daemon overrides and Docker-in-Docker.

## Architecture

```mermaid
flowchart LR
  subgraph USER["💻 User machine"]
    browser["<b>Browser</b><br/>web UI · browser editor"]
    cli["<b>scantor CLI</b><br/>a <b>task</b> folder on disk"]
    agent["<b>LLM agent</b><br/>MCP client"]
  end

  subgraph MASTER["🖥️ Master · public server"]
    traefik{{"<b>traefik</b> · optional<br/>0.0.0.0:443 · 0.0.0.0:80<br/>TLS for every public port"}}
    cloudflared{{"<b>cloudflared</b> · optional<br/>Cloudflare Tunnel, no open port<br/>web UI · /api · /mcp<br/>disclaimer page"}}
    bnode["<b>node daemon</b><br/>the built-in node<br/>starts <b>workers</b> here"]
    bdns["<b>node resolver</b><br/>DNS of the workers here"]
    orch["<b>orchestrator</b><br/>127.0.0.1:3000<br/>web UI · /api · /mcp<br/>127.0.0.1:3001<br/>browser editor origin<br/>127.0.0.1:3002<br/>disclaimer page"]
    editor["<b>editor</b> · one per user<br/>code-server, no port<br/>edits <b>task</b> folders"]
    mongo[("<b>mongo</b><br/>127.0.0.1:27017 admin<br/>tasks · revisions · scans<br/>analyses + results")]
    mexp["<b>mongo-express</b><br/>127.0.0.1:8081 admin"]
    rabbit[["<b>rabbitmq</b><br/>127.0.0.1:5672 AMQP<br/>127.0.0.1:15672 admin<br/>one queue per <b>scan</b><br/>holding its <b>analyses</b>"]]
    rustfs[("<b>rustfs</b><br/>127.0.0.1:9000 S3<br/>127.0.0.1:9001 admin<br/>files · exports<br/>task snapshots")]
    registry[("<b>registry</b><br/>127.0.0.1:5000<br/>one image per <b>revision</b>")]
  end

  subgraph REMOTE["🏠 Remote node · behind NAT"]
    rnode["<b>node daemon</b><br/>scantor node container<br/>no open port"]
    rdns["<b>node resolver</b> · zdns<br/>host network<br/>worker network gateway :53<br/>one cache for all workers"]
    sched["<b>scheduler worker</b><br/>one per scan, runs a<br/><b>template</b> or schedule()"]
    subgraph RUNNER["<b>runner workers</b>"]
      p1("<b>process</b> 1<br/>run(analysis)")
      p2("<b>process</b> 2<br/>run(analysis)")
      pn("<b>process</b> …<br/>× processes")
    end
  end

  targets(("🌐 scan<br/>targets"))
  dns(("🌐 upstream or<br/>root servers"))
  operators(("🌐 operators of<br/>scanned hosts"))

  browser & cli & agent --> orch
  operators -->|"disclaimer page<br/>opt-out requests"| orch
  traefik -.- orch
  cloudflared -.- orch
  bnode -->|"④ assignments"| orch
  bnode -->|"starts"| bdns
  orch -.->|"relays"| editor
  orch -->|"⑦ store results"| mongo
  mexp --> mongo
  orch -->|"③ create scan queue<br/>⑦ consume results"| rabbit
  orch --> rustfs
  orch -->|"② push revision"| registry

  rnode -->|"④ assignments<br/>opt-out list"| orch
  rnode -->|"④ pull image"| registry
  rnode -->|"starts"| sched & RUNNER & rdns
  sched -->|"⑤ analyses"| rabbit
  RUNNER -->|"⑥ analyses · results"| rabbit
  RUNNER -->|"files"| rustfs
  RUNNER -->|"⑥ scan<br/>never opted-out targets"| targets
  sched & RUNNER -->|"resolve names"| rdns
  rdns -->|"recursive · iterative"| dns

  classDef dyn stroke-dasharray: 5 4
  class editor,sched,rdns,bdns dyn
  style RUNNER stroke-dasharray: 5 4
```

Each outer frame is a host. Inside the master and the remote node every shape is a Docker container,
except the rounded processes inside a runner worker; dashed ones are started by scantor itself: workers and
editors on demand, and one node resolver by every node daemon. Arrows point from the side that opens the
connection: a remote node only connects out to the master, so it works behind NAT and firewalls. Workers resolve
names through the node resolver of their node, a DNS server on the host network that listens only on port 53 of
the worker network's gateway and keeps one cache for all workers of the node. It resolves recursively through
upstream servers or iteratively from the root servers; while it is disabled or not ready, new workers use Docker's
DNS instead. The master's built-in node runs workers and its node resolver exactly like a remote node. Ports
and addresses are the defaults of [`.env.example`](.env.example), and every host port maps to the same container
port. Public ports bind to `SCANTOR_BIND_ADDRESS`, admin ports to `SCANTOR_ADMIN_BIND_ADDRESS`. To reach the
master from other machines, enable Traefik, which serves every public port on `:443` by host name (`<domain>`,
`editor.`, `disclaimer.`, `amqp.`, `s3.`, `registry.`), or bind the public ports to a reachable address. The optional
`cloudflared` connects out to Cloudflare and serves the web UI, `/api` and `/mcp` at a second URL, the tunnel URL,
and with a second route the disclaimer page, without any open port. The disclaimer page is the master's one page for
the public, at a host name of its own: it tells the operators of scanned hosts who scans them and takes their
opt-out requests. Every node daemon fetches the master's opt-out list with its assignments, rejects its workers'
connections to opted-out addresses in a firewall table on the worker network and lets its node resolver refuse
opted-out domains.

1. A user writes a **task** in the browser editor, with the CLI or through an LLM agent, and publishes it.
2. The orchestrator builds the task into the image of a new **revision** and pushes it to the registry.
3. A user starts a **scan** of a revision. The orchestrator creates the scan's queue and places its
   **workers** on **nodes**: one scheduler worker plus `workers` runner workers.
4. Each node daemon long-polls its assignments, pulls the revision's image and starts the workers.
5. The scheduler worker runs a **template** or the task's `schedule` and queues one message per
   **analysis**.
6. Each runner worker runs `processes` connector **processes**. A process takes one analysis at a time,
   runs `run` against its target, resolving names through the node resolver, uploads the files to S3 and
   publishes the result.
7. The orchestrator stores the results in MongoDB, where you query and export them.

## Concepts

| Term | Meaning |
|---|---|
| **task** | A folder with a manifest `scantor.yaml`, a `Dockerfile` and an entry file. The code defines the config and result types and two functions: `schedule`, which yields analysis configs, and `run`, which turns one analysis config into one result. |
| **revision** | An immutable, numbered build of a task (`echo@3`; `echo@latest` is the newest ready one). Scans always run a revision. |
| **template** | A ready-made `schedule`: `single`, `list`, `range`, `repeat`, `tranco`, `crux` or `cidr`. |
| **scan** | One execution of a revision with a task config, a scan config and scan settings. |
| **analysis** | One unit of work of a scan, identified as `<scanId>-<seq>`. It ends with a typed result or an error. |
| **worker** | A container that runs a revision's image for one scan: one scheduler, plus as many runners as the scan's `workers` setting. Each worker runs several connector processes (`processes`), each handling one analysis at a time. |
| **node** | A Docker host that runs workers. The master has a built-in node; remote nodes add more. |
| **script** | A Python folder with a manifest `scantor-script.yaml`, a `Dockerfile` and an entry file that evaluates the results and files of your scans. Scripts have no revisions. |
| **script run** | One execution of a script on up to 20 of your scans: the folder as it was at the start is built and run in one container on the master. It ends `completed` with a result and output files, `failed` or `cancelled`. |
| **bundle** | One file that holds a ready revision as a Docker image, with the runtime and the revision's defaults. It runs with only Docker, without the platform. |
| **bundle run** | One `docker run` of a bundle outside the platform. It ends with plain result files in the folder mounted at `/work`. |
| **space** | Where something lives and who can use it: your personal space, or the space of a group you are a member of. Every task, script, scan, upload and git credential is in one space, and names are unique per space. |
| **group** | A set of users that admins manage. Every member has the same access to the group's space. A group's tasks and scripts are addressed as `<group>/<name>` (`team-a/echo`, `team-a/echo@3`); a bare name always means your personal space. |
| **disclaimer page** | The one public page of the master, at a host name of its own: it tells the operators of scanned hosts who scans them, and its opt-out form takes their opt-out requests. Admins write it in Markdown or HTML. |
| **opt-out** | An address, range, domain or AS number that no worker may reach, from an approved opt-out request or added by an admin. Every node enforces the opt-out list. |

A task has three config levels, each a typed object whose fields should all have defaults:

| Config | Given | Passed to | Example |
|---|---|---|---|
| **task config** | once per scan | every `schedule` and `run` call | request timeout, user agent |
| **scan config** | once per scan | `schedule` | which list, how many entries |
| **analysis config** | yielded by `schedule`, one per analysis | `run` | one domain |

**Scan settings** are the platform side of a scan: `workers`, `processes`, the timeout and retries of an
analysis, and the CPU and memory of each process. Their defaults come from the manifest; every scan can
override them.

## The CLI

The `scantor` CLI authors, validates, publishes and runs tasks, inspects scans and results, and runs
scripts. Install it in one of three ways:

| Option | Install |
|---|---|
| native binary (Linux, macOS) | download `scantor-<os>-<arch>` (`darwin` or `linux`, `amd64` or `arm64`) from the [releases](https://github.com/lonetis/scantor/releases), make it executable and put it on your `PATH` as `scantor` |
| Docker shim | `curl -fsSLo ~/.local/bin/scantor https://github.com/lonetis/scantor/releases/latest/download/scantor.sh && chmod +x ~/.local/bin/scantor` runs the CLI image with the current directory mounted |
| from this repository | `just cli <command>` runs the CLI of the dev stack |

The CLI reads its credentials only from two environment variables. Create an API key on the **CLI & MCP
access** page of the web UI, which also shows ready-to-paste lines:

```sh
export SCANTOR_URL=https://scantor.example.com
export SCANTOR_TOKEN=sk_scantor_…
scantor whoami
```

`validate`, `dev run` and `dev debug` build and run tasks with your local Docker. The browser editor has
the CLI preinstalled and configured. Every command and flag is in the [CLI reference](docs/guide/cli.md).

## Writing a task

Create a task folder from a scaffold of a language and a template (`custom` for your own schedule):

```sh
scantor init my-task --language python --template custom
```

The web UI (**New task**, from a scaffold, a git repository or an uploaded folder) and the MCP tool
`create_task` do the same. The scaffold publishes unchanged. Its `main.py` defines a task with its own
schedule:

```python
from collections.abc import Iterator

from pydantic import BaseModel, Field

import scantor


class TaskConfig(scantor.Config):
    greeting: str = "Hello"


class ScanConfig(scantor.Config):
    count: int = Field(default=3, ge=0, le=1000, description="Number of analyses.")


class AnalysisConfig(scantor.Config):
    n: int


class Result(BaseModel):
    text: str


def schedule(ctx: scantor.Context, scan_config: ScanConfig, task_config: TaskConfig) -> Iterator[AnalysisConfig]:
    # Must be deterministic: the same configs always yield the same analyses in the same order.
    for n in range(scan_config.count):
        yield AnalysisConfig(n=n)


def run(ctx: scantor.Context, analysis_config: AnalysisConfig, task_config: TaskConfig) -> Result:
    ctx.log("info", "analysing", n=analysis_config.n)
    return Result(text=f"{task_config.greeting}, number {analysis_config.n}!")


task = scantor.Task(
    task_config=TaskConfig,
    scan_config=ScanConfig,
    analysis_config=AnalysisConfig,
    result=Result,
    schedule=schedule,
    run=run,
)
```

Next to it are the manifest and the Dockerfile:

```yaml
# scantor.yaml
scantor: 1
name: my-task
language: python
defaults:        # optional scan settings defaults
  workers: 2
  processes: 4
  timeout: 2m
```

```dockerfile
ARG SCANTOR_BASE
FROM ${SCANTOR_BASE}
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
```

Keep `schedule` deterministic and do network requests in `run`. Raise `Fatal` for permanent failures
and `Retry` for transient ones, store large outputs as files with `ctx.files`, and record expected
outcomes (an unreachable host) in the result instead of failing. The authoring guide of each language
([Python](docs/guide/authoring-python.md), [TypeScript](docs/guide/authoring-typescript.md),
[JavaScript](docs/guide/authoring-javascript.md), [Go](docs/guide/authoring-go.md)) covers the
definition API, the context, files, errors, type checking and debugging; the
[templates](docs/guide/templates.md), [manifest](docs/guide/manifest.md) and
[errors and retries](docs/guide/errors-and-retries.md) guides cover the rest. The
[example tasks](tasks/) use every language and template.

## The local dev loop

```sh
scantor validate my-task                  # every publish check: manifest, Dockerfile, build, describe, type check
scantor dev run my-task --limit 3         # build and run locally: schedule, then up to 3 analyses
scantor dev run my-task --task-config '{"greeting": "Hi"}' --scan-config '{"count": 5}'
scantor dev run my-task --remote          # the same as a test run on the platform, without local Docker
scantor dev debug my-task                 # run one analysis under a debugger (the scaffold has a VS Code launch configuration)
scantor push my-task -m "count numbers" --wait   # upload and publish a revision
```

`dev run` prints results and logs and copies produced files to `.scantor/out/` in the task folder. `push`
creates the task on the platform (the manifest `name` identifies it in your personal space, or in a group with
`--group`) and publishes `my-task@1`, then `my-task@2` and so on. In the browser editor, `scantor dev run` runs
as a test run and `scantor push` publishes the workspace; the task page of the web UI offers the same test runs
and publishing.

## Starting and managing scans

```sh
scantor scans start my-task@latest --scan-config '{"count": 1000}' --workers 4 --processes 8
scantor scans watch <scan>                # live progress until the scan finishes
scantor scans list --state running,paused
```

Configs are JSON objects given inline, as `@file` or `-` (stdin); fields you omit take their defaults.
Settings come from the manifest; `--workers`, `--processes` and `--settings '<json>'` override them. Scans
above the instance's confirmation threshold need `--confirm`. For the `list` template, upload a file
first with `scantor uploads create domains.txt` and pass `{"upload": "<id>"}` as the scan config.

| Action | CLI | Effect |
|---|---|---|
| pause, resume | `scantor scans pause <scan>`, `scantor scans resume <scan>` | stop and continue consuming analyses; nothing is lost |
| scale | `scantor scans scale <scan> --workers 8 --processes 4` | changes a running scan live |
| allocate (admins) | `scantor scans allocate <scan> --node scan-eu-1=4 --limit builtin=0` | keeps 4 of the scan's workers on `scan-eu-1` and none on the built-in node; the rest are placed as usual |
| cancel | `scantor scans cancel <scan>` | stops the scan for good; results so far are kept |
| retry failed | `scantor scans retry-failed <scan>` | runs failed and lost analyses again in the same scan |
| restart | `scantor scans restart <scan>` | starts a new scan with the same revision, configs and settings |
| delete | `scantor scans delete <scan>` | removes a finished scan with its results and files |
| diagnose | `scantor scans conditions <scan>`, `scantor scans events <scan>`, `scantor scans worker logs <scan> <worker>` | why a scan does not progress, its timeline, a worker's log |

In the web UI, **New scan** offers the same as forms generated from the revision's config types, with a
size estimate for template schedules. The scan page shows progress, statistics and conditions, and has
tabs for results, a query console, workers, events and exports, plus buttons for every action above.

To get a push notification when a scan finishes or runs into trouble, open the **Notifications** section
of your account page, pick a ntfy topic (or let **Generate** pick a hard-to-guess one), choose what to be
notified about, save, and subscribe to the shown URL in the [ntfy app](https://ntfy.sh). **Send test
notification** checks the setup. Anyone who knows a topic on the public ntfy.sh can read it; your
operator can point the instance at a private ntfy server instead.

## Results

Every analysis records its config, its typed result or error, its attempts, the tail of its log and its
files.

```sh
scantor analyses list <scan> --status failed,lost
scantor analyses get <scanId>-<seq>
scantor analyses query <scan> --filter '{"result.status": {"$gte": 500}}' --projection '{"config": 1, "result.status": 1}'
scantor analyses aggregate <scan> --pipeline '[{"$group": {"_id": "$status", "n": {"$sum": 1}}}]'
scantor files get <scanId>-<seq> <file id>
scantor export <scan> --format csv --fields seq,config,result --file results.csv
scantor export <scan> --background --file results.jsonl   # large scans
scantor export <scan> --format parquet --wait             # typed tables and download lists
scantor exports download <export> --files                 # the tables and every file, verified
```

Queries and aggregations are MongoDB filters and pipelines over the analyses of one scan; operators that
run code or read other data are rejected. Exports are JSONL or CSV, optionally filtered and limited to
some fields, or Parquet; background exports appear on the scan's **Exports** tab and in `scantor exports list`.
A parquet export types the config and result columns from the task's schemas, links the scan's files instead of
copying them and comes with an export manifest and checksums. Its **Download links** dialog (or
`scantor exports links`) shows one-line wget and aria2c commands that download the tables and every file to
`files/<seq>/<fileId>/<safeName>`, resume when run again and verify with `sha256sum -c`; the link inside is a secret
bound to you. The [exports guide](docs/guide/exports.md) covers the tables, the downloads and reading them with
DuckDB, Polars or pandas. The REST API is described at `<your scantor URL>/api/docs`.

## Evaluating results with scripts

When queries are not enough, for example to read a file of every analysis of a large scan, write a
script. It runs on the master, reads your scans through `scantor.script` and needs no download of the
data. Paste the task's result model into `models.py`, then define `run`:

```python
from pydantic import BaseModel

import scantor
from models import Result  # the task's result model, here with a FileRef field `headers`
from scantor.script import Analysis, Script, ScriptContext


class Summary(BaseModel):
    analyses: int
    with_csp: int


def has_csp(analysis: Analysis[Result]) -> bool:  # module level: runs in worker processes
    assert analysis.result is not None
    return "content-security-policy" in analysis.read_json(analysis.result.headers)


def run(ctx: ScriptContext, config: scantor.Empty) -> Summary:
    stream = ctx.analyses(ctx.scans[0], result=Result, status="succeeded")
    found = sum(ctx.map(has_csp, stream, processes=ctx.cpus))
    return Summary(analyses=stream.count, with_csp=found)


script = Script(run=run, result=Summary)
```

```sh
scantor scripts init csp-report                                     # scaffold the script folder
scantor scripts run csp-report --scan <scan> --limit 100 --follow   # upload it, try it on 100 analyses
scantor scripts run csp-report --scan <scan> --follow               # run it on every analysis
scantor scripts runs outputs get <run> <output>                     # download an output file
```

The **Scripts** page of the web UI offers the same: create and edit scripts, start runs (also from a
scan's page with **Run script**), follow their progress and logs, and download their outputs; agents
do it with the MCP tools. Long runs checkpoint their position and continue with a restart with resume.
The [scripts guide](docs/guide/scripts.md) covers the whole API.

## Sharing a task as a bundle

A bundle is one file with a ready revision, the runtime and the revision's defaults. Create it on the
revision page (**Bundle**) or with the CLI, and hand it to anyone with Docker:

```sh
scantor revisions bundle my-task@3        # create the bundle, wait, download my-task-3-linux-amd64.bundle.tar.gz
```

The recipient needs no account and no CLI. They load the file once and run it in a folder of its own; the
results land in `results/<time>/` of that folder as `results.jsonl`, `run.json` and the analyses' files:

```sh
docker load -i my-task-3-linux-amd64.bundle.tar.gz
docker run --rm -v "$PWD:/work" localhost/scantor/my-task:3 --scan-config '{"count": 100}' --processes 4
```

A bundle contains the complete task image, so share it only with people who may see your code. The
[bundles guide](docs/guide/bundles.md) covers configs, local files, settings, results, platforms and a
hardened `docker run`.

## Working in groups

Everything you create lives in your personal space unless you put it into a group. Admins create groups and
add members under **Admin → Groups**, or with the CLI:

```sh
scantor groups create team-a --member alice@example.com --member bob@example.com   # admins only
```

Every member has the same access to the group's tasks, scripts, scans, uploads and git credentials: members
edit, publish, run, move and delete them like their own, and lose access as soon as an admin removes them.
Whatever a member created stays with the group when that member leaves. A group's tasks and scripts are
addressed as `<group>/<name>` and its revisions as `team-a/my-task@3`; a bare name always means your personal
space.

```sh
scantor groups list                                  # the groups you are a member of
scantor push my-task --group team-a --wait           # create the group's task team-a/my-task and publish team-a/my-task@1
scantor scans start team-a/my-task@latest --scan-config '{"count": 100}'   # a scan of a group task lands in the group
scantor scripts run team-a/csp-report --scan <scan>  # a group script reads the group's scans
scantor tasks move my-task --group team-a            # move a personal task into the group (--personal moves it back)
```

In the web UI the create forms have a **Group** field, the task, script and scan lists filter by group, and the
detail pages have a **Move** action; agents pass `group` to `create_task`, `create_script` and `start_scan`. A
scan starts in its task's space unless you choose another one (`--group` or `--personal`). Moving a task takes
its revisions, test runs and bundles along, moving a script its runs, and moving a scan its results. A task
imported from git keeps its git credential when it moves, but pulls only with a credential of its own space: the
first pull after a move needs `scantor tasks pull <task> --credential <id>` with a credential of the new space (or
`--no-credential` for a public repository), and the pull stores that choice. The lists filter by space in the CLI
too: `--group`, `--user` or `--mine` on `tasks list`, `scans list`, `scripts list`, `exports list` and `jobs list`. The browser
editor shows the workspace of each of your groups next to your own, under `~/groups/<group>`: restart the editor
after you join a group to see it there, and leaving a group stops your editor. Admins set each group's worker
limit and whether it may run privileged tasks.

## Responsible scanning

The operators of the hosts you scan should find out who scans them and be able to stop it. Admins publish the
master's disclaimer page under **Admin → Disclaimer** (Markdown or HTML, with the placeholder `{{optOutForm}}` for
the opt-out form), review the opt-out requests under **Admin → Opt-outs**, and add opt-outs directly; or with the
CLI:

```sh
scantor disclaimer set --title "Research scans by Example University" --content @disclaimer.md --enable   # admins only
scantor opt-outs requests list --state pending
scantor opt-outs requests approve <optOutRequestId>
scantor opt-outs create 198.51.100.0/24 example.org --note "asked by mail"
scantor opt-outs export -f opt-outs.json  # the whole list, which opt-outs import reads on another master
scantor opt-outs blocklist                # the compiled list and which nodes enforce it
```

Every node rejects its workers' connections to opted-out addresses and refuses opted-out domains in its DNS
resolver; with strict enforcement (`SCANTOR_OPT_OUT_ENFORCEMENT`), workers are placed only on nodes that enforce the
current list. Domains and AS numbers are resolved again once a day. Task code reads the page's URL from its context
(`ctx.disclaimer_url`, `ctx.disclaimerUrl`, `ctx.DisclaimerURL()`) and puts it into its User-Agent, as the
[`origins`](tasks/origins) and [`http-status`](tasks/http-status) examples do. The [responsible
scanning](docs/guide/responsible-scanning.md) guide covers the setup, the bounds of the list and what enforcement
does not cover.

## Using scantor with LLM agents

scantor has a built-in MCP server at `<your scantor URL>/mcp`. With it an agent such as Claude Code
writes a task, tests and publishes it, runs scans and analyses the results, including the files the
analyses stored, and writes and runs scripts that evaluate them, with your account and permissions. An
agent tries a script on a sample and asks you before it runs one on every analysis. Connect Claude Code
with OAuth:

```sh
claude mcp add --transport http scantor https://scantor.example.com/mcp
```

or with an API key (`--header "Authorization: Bearer $SCANTOR_TOKEN"`). Web-hosted clients such as
claude.ai connect from the internet: give them `<tunnel URL>/mcp` of an instance with a Cloudflare Tunnel, once
the operator has allowed `https://claude.ai` as a redirect origin. The [MCP guide](docs/guide/mcp.md) covers
other clients, access levels, the tools and the agent loop.

This repository is also a Claude Code plugin marketplace. The `scantor` plugin adds three skills, one
for developing tasks, one for running scans and analysing results and one for writing and running
scripts, and connects the MCP server from the `SCANTOR_URL` and `SCANTOR_TOKEN` environment variables
(without `SCANTOR_URL`, the dev stack at `http://localhost:3000`):

```sh
export SCANTOR_URL=https://scantor.example.com SCANTOR_TOKEN=sk_scantor_…   # before starting Claude Code
claude plugin marketplace add lonetis/scantor
claude plugin install scantor@scantor
```

Inside Claude Code the same works with `/plugin marketplace add lonetis/scantor` and
`/plugin install scantor@scantor`.

## User guides

All guides are in [`docs/guide/`](docs/guide/README.md). They are also built into the CLI and served to
MCP clients.

| Guide | Read it to |
|---|---|
| Authoring in [Python](docs/guide/authoring-python.md), [TypeScript](docs/guide/authoring-typescript.md), [JavaScript](docs/guide/authoring-javascript.md), [Go](docs/guide/authoring-go.md) | write a task |
| [Templates](docs/guide/templates.md) | use and wrap the built-in schedules |
| [Manifest](docs/guide/manifest.md) | write `scantor.yaml` and size workers |
| [Scripts](docs/guide/scripts.md) | evaluate the results and files of your scans with Python scripts |
| [Errors and retries](docs/guide/errors-and-retries.md) | understand failures and recover from them |
| [CLI reference](docs/guide/cli.md) | look up every command and flag |
| [MCP](docs/guide/mcp.md) | connect agents |
| [Remote nodes](docs/guide/remote-nodes.md) | add Docker hosts as nodes |
| [Bundles](docs/guide/bundles.md) | run a revision anywhere with only Docker |
| [Exports](docs/guide/exports.md) | export results as JSONL, CSV or Parquet and download a scan's files |
| [Responsible scanning](docs/guide/responsible-scanning.md) | publish a disclaimer page, review opt-out requests and enforce the opt-out list |
