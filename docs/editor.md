# Editor and workspace helpers

This document specifies the browser editor and the workspace helpers. On the editor side it covers the
`scantor-editor` image (code-server, the toolchain stage shared with the devcontainer, extensions,
machine settings, connectors at the well-known paths), the per-user editor container, which mounts the user's
personal workspace and the group workspaces of the user's groups, and its lifecycle (spawn on demand, idle stop,
reaper, stop on leaving a group), the per-user `editor` API key, and the separate editor origin with
its proxy (one-time-code cookie handoff, HTTP and WebSocket proxying over a unix socket, header
stripping, `frame-ancestors`). On the helper side it covers the workspace helper containers
(`scantor workspace …`) through which the orchestrator performs **every** workspace file operation:
their exact Docker profile, their stdin/stdout protocol and every operation. Workspace semantics (single
source of truth, dirty detection, git import rules) are summarised in [architecture](architecture.md)
§11.1. The task pack format and the task pipeline are in [tasks](tasks.md), the REST routes in
[api](api.md), and the deployment of volumes and ports in [deployment](deployment.md).

## 1. Overview

```
 browser (dashboard origin SCANTOR_PUBLIC_URL)            browser (editor origin SCANTOR_EDITOR_URL)
   │ POST /api/editor/session ──► {url: <editor>/_auth?code=…}   │ GET /_auth?code ─► Set-Cookie scantor_editor
   │                                                              │ GET/WS /…  (cookie)
   ▼                                                              ▼
 orchestrator :3000 (dashboard listener)              orchestrator :3001 (editor listener, editor host only)
   editor manager: start/stop, API key, reaper          proxy: cookie → userId → safe connect
        │ Docker API                                        │ /run/scantor/editor-sockets/<userId>/code.sock
        ▼                                                   ▼
 container scantor-editor-<userId>  (scantor-editor image, uid 1000, network scantor-sandbox, no Docker socket)
   code-server --socket /run/scantor-editor/code.sock      ◄── volume scantor-editor-sockets, subpath <userId>
   /home/coder            ◄── volume scantor-editor-home, subpath <userId>
   /home/coder/workspace  ◄── volume scantor-workspaces,  subpath <userId>   (one folder per task)
   /home/coder/groups     ◄── tmpfs (root-owned 0755), below it one mount per group of the user:
   /home/coder/groups/<groupName> ◄── volume scantor-workspaces, subpath groups/<groupId>   (the group workspace)
   env SCANTOR_URL=http://orchestrator:3000  SCANTOR_TOKEN=<editor key>  SCANTOR_DEV_MODE=remote

 orchestrator ──► throwaway helper scantor-h-<uuid> (scantor image, subpath <userId> or groups/<groupId>, --network none) ◄─ stdin/stdout ─►
```

- The orchestrator process **never mounts or reads** `scantor-workspaces` or `scantor-editor-home`.
  Editors (the user's own process) and helpers (the scantor binary in a sandbox) are the only consumers.
- code-server has **no network listener**. It listens only on a unix socket in a per-user directory of
  the volume `scantor-editor-sockets`, which the orchestrator mounts whole.
- The editor is **owner-only**. Admins never open another user's editor; they read files through the
  API (which uses helpers).
- One editor per user shows the user's **personal workspace** and the **group workspace** of every group the user
  was a member of when the editor started (§4, §6.5). Members share a group workspace: each member's editor mounts
  the same `groups/<groupId>` directory. Admin power never mounts or opens a group workspace of a group the admin
  is not a member of.

## 2. The `scantor-editor` image

### 2.1 Stages

`editor/Dockerfile` (build context: the repo root) has two public stages plus internal build stages:

| Stage | Base | Contents | Used by |
|---|---|---|---|
| `toolchain` | `debian:trixie-slim` | Go 1.27.3 (`/usr/local/go`, copied from `golang:1.27.3-trixie`), Node 26 (copied from `node:26.12.1-trixie-slim`), Python 3.14 (copied from `python:3.14-slim-trixie`), uv 0.13.4 (`ghcr.io/astral-sh/uv:0.13.4`), just 1.59.0 (release tarball, checksum-pinned), basedpyright 1.40.2 (npm global), gopls v0.24.0, delve v1.27.2, git, curl, ca-certificates, bash, jq, less, procps, openssh-client, the runtime libraries the copied toolchains need (`libatomic1` for Node and code-server; `libffi8`, `libgdbm6t64`, `libncursesw6`, `libreadline8t64`, `netbase` for Python), and the connectors at the well-known paths below (owned by uid 1000) | `.devcontainer/` (with the docker-in-docker feature; postCreate links the repo connectors to the well-known paths, [development](development.md) §2) and the `editor` stage |
| `editor` | `toolchain` | code-server 4.141.0 (`/usr/lib/code-server` copied from `codercom/code-server:4.141.0`, symlink `/usr/bin/code-server`), user `coder` 1000:1000, `scantor` CLI, schemas, baked extensions, machine settings, entrypoint; the connectors are inherited from `toolchain` | the per-user editor container |

Internal stages build what `toolchain` and `editor` copy: `go-tools` (gopls, dlv), `scantor` (the
`scantor` binary with the bake `VERSION`/`COMMIT`/`IMAGE_PREFIX` ldflags, its own Go build so the image
depends on no other image build), `js-connector` (the `npm pack` of `connectors/js` with `dist/` and its
nested production `node_modules`, `scantorVersion` stamped as in `scantor-base-js`), `js-root`
(`connectors/js/check-tools`: typescript and @types/node for the root `/node_modules`), `go-connector`
(`connectors/go` without its image build files) and `go-modcache` (a module cache with the Go
connector's and the Go scaffold's dependencies, copied to `/opt/scantor/gomodcache`; the entrypoint seeds
the persistent `GOMODCACHE` from it, §2.4, so gopls and builds of scaffolded tasks need no network). The Python connector is installed system-wide with
`uv pip install --system` under the base image's constraints. The build context filter is
`editor/Dockerfile.dockerignore`, an allowlist.

Paths in the `editor` stage. These are the same well-known paths as in the base images, so imports
resolve exactly as at runtime ([tasks](tasks.md)):

| Path | Content |
|---|---|
| `/usr/local/lib/python3.14/site-packages/scantor/…` | Python connector plus its pinned dependencies (installed with the same `PIP_CONSTRAINT` file as `scantor-base-python`) |
| `/node_modules/@scantor/connector` | JS/TS connector (compiled `dist/`, re-exports `z`) with its dependencies nested; `/node_modules/typescript` and `/node_modules/@types/node` beside it, as in `scantor-base-js`. Node resolution walks up from `/home/coder/workspace/<task>` to `/node_modules`. |
| `/opt/scantor/connectors/go` | Go connector module, the target of the scaffolds' `replace` directive |
| `/opt/scantor/gomodcache` | the Go connector's and the Go scaffold's module dependencies, copied into `GOMODCACHE` at every start (§2.4) |
| `/usr/local/bin/scantor` | the `scantor` binary of the same version (CLI) |
| `/opt/scantor/schemas/` | `task-manifest.schema.json` and the other schemas (YAML IntelliSense without network access) |
| `/opt/code-server/extensions` | baked extensions (read-only at runtime) |
| `/opt/scantor/editor/machine-settings.json` | machine settings, copied on every start (§2.3) |
| `/usr/local/bin/scantor-editor-entrypoint` | entrypoint (§2.4) |

Image environment:

- `HOME=/home/coder`
- `PATH` = Go, Node, Python and `/home/coder/go/bin` + `/home/coder/.local/bin` + defaults
- `GOPATH=/home/coder/go`, `GOMODCACHE=/home/coder/go/pkg/mod` and `GOTOOLCHAIN=local` (the rootfs is
  read-only, so module downloads go to the persistent home; no automatic toolchain downloads)
- `PIP_CONSTRAINT` as in the base image, `NPM_CONFIG_UPDATE_NOTIFIER=false`
- `WORKDIR /home/coder/workspace`, `USER 1000:1000`

The image is about 2.5 GB. CI builds it for linux/amd64 and linux/arm64 together with the base images of
the same version, so editor IntelliSense and runtime behaviour use identical connector versions.

### 2.2 Extensions

Extensions are installed at build time from Open VSX, pinned, into `/opt/code-server/extensions`:
`code-server --extensions-dir /opt/code-server/extensions --install-extension <id>@<version>`. The list
lives in `editor/extensions.txt`.

| Extension | Version | Purpose |
|---|---|---|
| `ms-python.debugpy` | 2026.6.0 | member of the `ms-python.python` pack, pinned before it so the pack resolves to this version |
| `ms-python.vscode-python-envs` | 1.40.0 | member of the `ms-python.python` pack, pinned likewise |
| `ms-python.python` | 2026.4.0 | interpreter selection, debugging. Pylance is not on Open VSX and is skipped. |
| `detachhead.basedpyright` | 1.40.2 | Python IntelliSense and type checking (the Pylance replacement) |
| `charliermarsh.ruff` | 2026.88.0 | Python lint and format |
| `golang.go` | 0.58.0 | Go (uses `gopls` and `dlv` from the image) |
| `redhat.vscode-yaml` | 2.0.0 (latest stable; 2.1.x builds are pre-releases) | `scantor.yaml` schema (modeline and machine setting) |
| `dbaeumer.vscode-eslint` | 3.0.34 | ESLint for TypeScript/JavaScript tasks (listed for them in `schemas/languages.json`) |

The build fails when the installed set (`--list-extensions --show-versions`) differs from
`editor/extensions.txt`, so an extension dependency can never pull in an unpinned version. TypeScript and
JavaScript IntelliSense is built into VS Code. Users cannot install more extensions in v1,
because the extensions directory is read-only (see future extensions).

### 2.3 Machine settings

Machine settings override user settings in code-server. The entrypoint writes them to
`~/.local/share/code-server/Machine/settings.json` on **every** start, so users cannot weaken them
permanently:

```json
{
  "task.allowAutomaticTasks": "off",
  "security.workspace.trust.enabled": true,
  "telemetry.telemetryLevel": "off",
  "redhat.telemetry.enabled": false,
  "update.mode": "none",
  "extensions.autoUpdate": false,
  "extensions.autoCheckUpdates": false,
  "extensions.ignoreRecommendations": true,
  "workbench.startupEditor": "none",
  "workbench.enableExperiments": false,
  "chat.disableAIFeatures": true,
  "files.exclude": { ".scantor-staging": true },
  "files.watcherExclude": { "**/node_modules/**": true, "**/.venv/**": true, "**/.scantor/**": true },
  "python.defaultInterpreterPath": "/usr/local/bin/python3",
  "python.languageServer": "None",
  "basedpyright.analysis.typeCheckingMode": "standard",
  "go.toolsManagement.autoUpdate": false,
  "go.toolsManagement.checkForUpdates": "off",
  "yaml.schemas": {
    "/opt/scantor/schemas/task-manifest.schema.json": "scantor.yaml",
    "/opt/scantor/schemas/script-manifest.schema.json": "scantor-script.yaml"
  },
  "terminal.integrated.defaultProfile.linux": "bash"
}
```

`.scripts/` (the script folders) is deliberately not in `files.exclude`. The image ships both manifest schemas
under `/opt/scantor/schemas/` and the Python connector including `scantor.script`, so script code type-checks and
runs in the terminal like task code.

Workspace trust stays **on**; the `--disable-workspace-trust` flag is never passed. Folders a user opens
start in restricted mode until the user trusts them. Trust is recorded per folder path, not per content: a
multi-root window (the personal workspace with the group workspaces, §2.4) stays restricted while any of its
folders is untrusted, and trusting the window trusts all its folders, including later changes other members make
in a group folder (§8.10). Together with `task.allowAutomaticTasks: off`, this
means a git-imported `.vscode/tasks.json` (`runOn: folderOpen`) never runs automatically.

`chat.disableAIFeatures` hides code-server's built-in chat and its AI features (a window-scoped setting,
so it applies from the machine settings). They would offer to sign in to a third-party AI service from
inside a workspace that holds task code and the editor's API key; agents reach scantor through MCP instead
([mcp](mcp.md)).

### 2.4 Entrypoint and code-server flags

```sh
#!/bin/sh
# /usr/local/bin/scantor-editor-entrypoint
set -eu
umask 022
data="$HOME/.local/share/code-server"
mkdir -p "$data/Machine" "$data/User"
cp /opt/scantor/editor/machine-settings.json "$data/Machine/settings.json"
[ -f "$HOME/.bashrc" ]  || cp /etc/skel/.bashrc  "$HOME/.bashrc"
[ -f "$HOME/.profile" ] || cp /etc/skel/.profile "$HOME/.profile"
# seed the persistent module cache with the Go connector's dependencies; files already there are kept
if ! { mkdir -p "$GOMODCACHE" && cp -R --update=none /opt/scantor/gomodcache/. "$GOMODCACHE/"; }; then
  echo "scantor-editor: could not seed $GOMODCACHE; Go modules are downloaded on first use" >&2
fi
# group workspaces: a multi-root workspace with the personal workspace and one folder per mounted group
workspace_file="$HOME/.local/share/scantor/scantor.code-workspace"
groups_root="${SCANTOR_GROUP_WORKSPACES:-}"            # ignored unless it matches [A-Za-z0-9/._-]+
folders=""
for dir in "$groups_root"/*/; do …; done               # appends {"name": <group>, "path": <root>/<group>}
                                                       # per directory whose name is a slug
if [ -n "$folders" ]; then                             # (written to a temp file, then renamed)
  printf '{"folders": [{"name": "personal workspace", "path": "%s"}%s], "settings": {}}' \
    "$HOME/workspace" "$folders" > "$workspace_file"
else
  rm -f "$workspace_file"
fi
exec /usr/bin/code-server "$@"
```

The workspace file is rewritten on every start, so it always lists exactly the group workspaces the container
mounts (§4); it is removed when none are mounted. Its folders are the personal workspace (`personal workspace`, a
name with a space, so it never equals a group name) and one folder per group named by the group's name. Group names
are slugs; a directory with another name never reaches the JSON.

The official image's `fixuid` entrypoint is not used. fixuid is a setuid helper; it does not work with
`no-new-privileges` or a read-only rootfs, and it is not needed because the container always runs as
1000:1000. Verified: code-server 4.141.0 runs as 1000:1000 with `--read-only`, `--cap-drop ALL`,
`no-new-privileges` and `--init`, serving on a 0600 unix socket on a volume subpath.

The orchestrator passes these arguments (`Cmd`):

| Flag | Value | Why |
|---|---|---|
| `--socket` | `/run/scantor-editor/code.sock` | unix socket only (`--bind-addr` is ignored) |
| `--socket-mode` | `600` | only uid 1000 inside the container and root in the orchestrator can connect |
| `--auth` | `none` | the proxy authenticates (§8) |
| `--disable-proxy` | – | no `/proxy/<port>` and `/absproxy` routes (they would expose user ports on the editor origin) |
| `--disable-telemetry`, `--disable-update-check`, `--disable-getting-started-override` | – | no outbound calls, no noise |
| `--user-data-dir` | `/home/coder/.local/share/code-server` | persistent per user (home volume) |
| `--extensions-dir` | `/opt/code-server/extensions` | baked, read-only |
| `--app-name` | `scantor (<user email>)` | the window title shows whose editor it is (§10, login CSRF) |
| positional | `/home/coder/.local/share/scantor/scantor.code-workspace` when the editor mounts group workspaces, else `/home/coder/workspace` | default folder or workspace when the URL has neither `?folder=` nor `?workspace=` |

The image's default `CMD` is the same set without `--app-name`, so a manually started container also
serves only the unix socket; the orchestrator always passes its own `Cmd`.

## 3. Uid, volumes and directories

- Every editor and every workspace helper (except `prepare`, §9.4) runs as **1000:1000**. Spaces are
  isolated by **volume subpaths**, not by uid: a container only ever sees the directories of its own user and of
  that user's groups. Symlinks inside a subpath resolve inside the container's own mount namespace, so they cannot
  reach other users' directories (verified).
- `scantor-workspaces` holds one **workspace per space**: `<userId>` for a personal space and `groups/<groupId>` for
  a group space (the **group workspace**). User ids and group ids are both uuids; the `groups/` parent keeps the two
  kinds apart, so a user purge never reaches a group workspace and a group purge never reaches a user directory. A
  group has no `scantor-editor-home` directory.
- Docker requires a volume subpath to exist before mounting it. The orchestrator creates the directories of a space
  through the `init` helper (§9.4): for a user `scantor-workspaces/<userId>` and `scantor-editor-home/<userId>`, for
  a group `scantor-workspaces/groups/<groupId>` (and the `groups/` parent), owned by 1000:1000, mode 0700 (0755 on a
  shared volume, §9.4 `prepare`). A user's `init` also creates the empty directory
  `scantor-editor-home/<userId>/groups`, the mountpoint of the editor's groups tmpfs (§4), so the container runtime
  never creates it as root inside the user's home. The orchestrator creates `scantor-editor-sockets/<userId>`
  directly (owned by 1000:1000, mode 0700), because it mounts that volume whole at `/run/scantor/editor-sockets`.
- Layout inside a workspace (personal or group alike): `<taskName>/…` (one folder per task, the task name being a
  slug), `.scripts/<scriptName>/…` (one folder per script, [scripts](scripts.md) §2.1; `.scripts` fails the
  task-name rule, so it never collides with a task folder), plus the reserved `.scantor-staging/` (§9.6).
- Inside a group workspace every member is uid 1000 as well: whatever one member puts there (code, a `.venv`, task
  configs, sockets, FIFOs, symlinks) is usable from every other member's editor. A symlink in a group folder resolves
  in the mount namespace of the editor that follows it, so the same link points into each viewer's own home or
  workspace (§8.10, §10). Helpers never follow symlinks.

## 4. The editor container

Engine API body of `POST /containers/create?name=scantor-editor-<userId>`, here for a user who is a member of the
group `team-a`:

```json
{
  "Image": "ghcr.io/lonetis/scantor-editor:1.4.0",
  "User": "1000:1000",
  "Cmd": ["--socket", "/run/scantor-editor/code.sock", "--socket-mode", "600", "--auth", "none",
          "--disable-proxy", "--disable-telemetry", "--disable-update-check", "--disable-getting-started-override",
          "--user-data-dir", "/home/coder/.local/share/code-server", "--extensions-dir", "/opt/code-server/extensions",
          "--app-name", "scantor (louis@example.com)", "/home/coder/.local/share/scantor/scantor.code-workspace"],
  "Env": [
    "SCANTOR_URL=http://orchestrator:3000",
    "SCANTOR_TOKEN=sk_scantor_editor_…",
    "SCANTOR_DEV_MODE=remote",
    "SCANTOR_WORKSPACE=/home/coder/workspace",
    "SCANTOR_GROUP_WORKSPACES=/home/coder/groups"
  ],
  "Hostname": "editor",
  "Labels": {
    "traefik.enable": "false",
    "com.docker.compose.project": "scantor-managed",
    "com.docker.compose.service": "",
    "scantor.managed": "true",
    "scantor.kind": "editor",
    "scantor.user": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11"
  },
  "StopTimeout": 10,
  "Healthcheck": {
    "Test": ["CMD", "curl", "-fsS", "-o", "/dev/null", "--max-time", "5", "--unix-socket", "/run/scantor-editor/code.sock", "http://localhost/healthz"],
    "Interval": 30000000000, "Timeout": 10000000000, "Retries": 3, "StartPeriod": 60000000000, "StartInterval": 2000000000
  },
  "HostConfig": {
    "Init": true,
    "RestartPolicy": { "Name": "no" },
    "NetworkMode": "scantor-sandbox",
    "CapDrop": ["ALL"],
    "SecurityOpt": ["no-new-privileges:true"],
    "ReadonlyRootfs": true,
    "PidsLimit": 1024,
    "Memory": 2147483648,
    "MemorySwap": 2147483648,
    "NanoCpus": 2000000000,
    "Tmpfs": { "/tmp": "rw,nosuid,nodev,size=536870912", "/home/coder/groups": "rw,nosuid,nodev,noexec,size=1048576,mode=755" },
    "LogConfig": { "Type": "local", "Config": { "max-size": "10m", "max-file": "2" } },
    "Mounts": [
      { "Type": "volume", "Source": "scantor-editor-home",    "Target": "/home/coder",           "VolumeOptions": { "Subpath": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11" } },
      { "Type": "volume", "Source": "scantor-workspaces",     "Target": "/home/coder/workspace", "VolumeOptions": { "Subpath": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11" } },
      { "Type": "volume", "Source": "scantor-editor-sockets", "Target": "/run/scantor-editor",   "VolumeOptions": { "Subpath": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11" } },
      { "Type": "volume", "Source": "scantor-workspaces",     "Target": "/home/coder/groups/team-a", "VolumeOptions": { "Subpath": "groups/9d4c2a71-5e3b-4f08-b6a2-7c1e0d9f3b84" } }
    ]
  },
  "NetworkingConfig": { "EndpointsConfig": { "scantor-sandbox": {} } }
}
```

| Field | Value | Notes |
|---|---|---|
| name | `scantor-editor-<userId>` | at most one per user |
| image | `${SCANTOR_IMAGE_PREFIX}scantor-editor:${SCANTOR_IMAGE_TAG}`, stored in `editors.image` | A running editor keeps its image until it stops; the next start uses the current one. |
| `User` | `1000:1000` | §3 |
| `Cmd` | §2.4; the positional default is the multi-root workspace file when group workspaces are mounted | |
| `Env` | exactly the five variables of §5 (`SCANTOR_GROUP_WORKSPACES` is set also without groups) | Nothing else: no infrastructure credentials, no Docker socket, no `SCANTOR_SECRET`. |
| network | `scantor-sandbox` | Reaches `orchestrator:3000` (the dashboard listener, with the editor API key) and the internet (pip, npm, go modules, git). The host's egress deny list applies ([nodes](nodes.md) §9.2), and so does the built-in node's opt-out table: the bridge of `scantor-sandbox` is in it, so terminals, extensions and language servers reach no opted-out address (`EHOSTUNREACH`; [nodes](nodes.md) §9.3). Editors keep Docker's DNS, so opted-out domain names still resolve there; their addresses are blocked only when the domain's opt-out blocks addresses. The disclaimer listener (`orchestrator:3002`) refuses opt-out requests from this network (403). |
| mounts | home, workspace, socket directory (all subpath `<userId>`), and one mount per group: subpath `groups/<groupId>` of `scantor-workspaces` at `/home/coder/groups/<groupName>`, sorted by name | No other volume, no bind mount, **no Docker socket**. The groups are the user's memberships (groups not being deleted) read after the `starting` transition and recorded in `editors.groups` before the container is created (§6.2). Group names are slugs and immutable; they are checked again before they become mount paths. |
| groups tmpfs | `/home/coder/groups`: `rw,nosuid,nodev,noexec`, 1 MiB, mode 0755, owned by root | uid 1000 without capabilities can create nothing there, so the only entries are the group mounts, the mountpoints never land in the home volume, and a user cannot turn one into a symlink. Docker sorts mounts by the depth of their target, so the tmpfs lies below the group mounts (verified). It is set also without groups. |
| hardening | `CapDrop ALL`, `no-new-privileges`, read-only rootfs, `Init`, `PidsLimit` `SCANTOR_EDITOR_PIDS_LIMIT` | Writable places: the home and workspace volumes, the group workspaces, `/tmp` (tmpfs, `SCANTOR_EDITOR_TMPFS_SIZE`) and the socket directory |
| resources | `Memory` = `MemorySwap` = `SCANTOR_EDITOR_MEMORY_LIMIT`, `NanoCpus` = `SCANTOR_EDITOR_CPUS` × 10⁹ | |
| restart | `no` | Editors start on demand only, never after a host reboot. |
| healthcheck | code-server's `GET /healthz` over the socket with `curl`, every 30 s (timeout 10 s, 3 retries, start period 60 s, start interval 2 s) | The probe the manager and the reaper use as well (§6.2, §6.4). `/healthz` has no heartbeat side effect, so the check never keeps an idle editor alive. Docker only reports the status; the reaper keeps its own probe. |

Mounts are fixed when the container is created, and a bind mount keeps working after its user left the group.
A membership change after the start therefore needs a new start: joining a group is reported as `restartRequired`,
leaving one (or the group's deletion) stops the editor (§6.5).

The editor runs on the master's host Docker daemon and is created by the orchestrator (dockerode, with
the TypeScript `managedLabels()`), not by a node daemon.

## 5. Environment and the CLI inside the editor

| Variable | Value | Meaning |
|---|---|---|
| `SCANTOR_URL` | the value of `SCANTOR_INTERNAL_URL` (the in-network orchestrator URL) | the CLI talks to the dashboard listener over `scantor-sandbox` |
| `SCANTOR_TOKEN` | the user's current `editor` API key (§7) | the CLI's credential |
| `SCANTOR_DEV_MODE` | `remote` | `scantor dev run` runs a platform **test run** (`POST /api/tasks/{task}/test-runs`, streamed over SSE) instead of building locally, because there is no Docker in the editor; like every test run it gets the master's disclaimer URL (a `SCANTOR_DISCLAIMER_URL` exported in the terminal does not count) and the built-in node's opt-out table applies to it. `scantor dev debug` exits 3 ("debugging needs local Docker"), and so does `scantor validate` ("validate needs local Docker"; the scaffold's "scantor: validate" task therefore only works outside the editor). |
| `SCANTOR_WORKSPACE` | `/home/coder/workspace` | Inside this tree, the CLI derives the task from the first path segment below it. `scantor push` then **only publishes** (`publishRevision`) instead of uploading, because the workspace already is the source of truth. |
| `SCANTOR_GROUP_WORKSPACES` | `/home/coder/groups` | The folder of the group workspaces. Below it the first path segment is the group's name and the rest follows the rule of `SCANTOR_WORKSPACE`: `<group>/<task>` is the group's task and `<group>/.scripts/<name>` its script, both addressed by the qualified name `<group>/<name>`. |

The CLI derives the task or script of the current folder as follows (`editorFolder`, `internal/cli/push.go`):

- Below `SCANTOR_GROUP_WORKSPACES` (checked first): `<group>/<task>[/…]` is the task `<group>/<task>` and
  `<group>/.scripts/<name>[/…]` the script `<group>/<name>`. The groups folder itself, a group's own folder
  (`<group>`), `<group>/.scripts` and a first segment that is not a slug are usage errors (exit 2). A groups folder
  that does not exist holds nothing.
- Below `SCANTOR_WORKSPACE`: `<task>[/…]` is the personal task `<task>`, `.scripts/<name>[/…]` the personal script
  `<name>`; the workspace root and `.scripts` are usage errors.
- In such a folder `scantor push` only publishes (`POST /api/tasks/<group>%2F<task>/revisions` for a group task),
  `scantor scripts push` only shows the script, `scantor dev run` runs a test run of that task and `scantor scripts
  run` starts that script. The folder decides the space: `--group` there must name the folder's own group, by its
  name or its id (an id is resolved with `getGroup`; exit 2 otherwise). Outside both trees the CLI uploads as everywhere else.

CLI behaviour is specified with the task pipeline in [tasks](tasks.md). The CLI takes credentials only
from `SCANTOR_URL` and `SCANTOR_TOKEN`; `SCANTOR_DEV_MODE`, `SCANTOR_WORKSPACE` and `SCANTOR_GROUP_WORKSPACES` only
select its mode ([architecture](architecture.md) §10). Every variable the CLI reads is listed in the CLI section of
`.env.example`.

## 6. Lifecycle

### 6.1 States

The `editors` document ([data model](data-model.md) §4.15, state machine §6.10):
`stopped → starting → running → stopping → stopped`; a failed start passes through `stopping` while its
cleanup runs (`starting → stopping → stopped`, with `error`), so a concurrent stop or a reaper in another
process never tears down twice.
`startedAt` is set on entering `starting` and binds editor cookies (§8.4). `apiKeyExpiresAt` records the
expiry of the current editor key (backbone change request, §12). `groups` (`[{id, name}]`) records the group
workspaces the current start mounts: the `starting` transition removes the previous start's set, the start records
its own before it creates the container (§6.2), and a stopped editor keeps the last set, which nothing reads.

### 6.2 Start (spawn on demand)

`POST /api/editor/session` (and only that route) starts an editor. The response returns at once with
`editor.state` `starting` or `running`; the start continues in the background (editor manager, `api`
component):

```
startEditor(user):
  doc := findOneAndUpdate({_id: userId, state: "stopped"} (upsert when missing),
                          {$set: {state: "starting", startedAt: now, image, error: null}, $unset: {groups}})
  if no transition (already starting/running) → return the current doc
  if count(editors in {starting, running}) > SCANTOR_EDITOR_MAX_RUNNING → revert to stopped, 429 tooManyRequests
  1. groups := the user's memberships (groups not being deleted), read now, after the transition
     $set {groups} guarded by {state: "starting", startedAt}   (a stop in between supersedes the start)
     helper init --user <userId>, then init --group <groupId> per group   (§9.4; cached per space per process)
  2. sockets dir /run/scantor/editor-sockets/<userId>: mkdir 0700 if missing; lstat must be a real directory
     (not a symlink); chown 1000:1000; unlink a stale code.sock
  3. delete the user's existing editor keys (configId "editor"); mint a new one (§7)
     → set apiKeyId, apiKeyExpiresAt
  4. DELETE /containers/scantor-editor-<userId>?force=true   (404 is fine; idempotent restart)
  5. ensure the image exists locally (pull when SCANTOR_IMAGE_PREFIX is not empty)
  6. create (§4, with one mount per recorded group) and start
  7. readiness: safe-connect (§8.5) + GET /healthz → 200; poll every 250 ms for up to SCANTOR_EDITOR_START_TIMEOUT
  8. $set {state: "running", containerId, containerName, lastActivityAt: now}
  on any failure: $set {state: "stopping", error: <message>} (claims the cleanup), stop cleanup (§6.3),
                  then $set {state: "stopped", stoppedAt: now}
```

### 6.3 Stop

```
stopEditor(user, reason, startedAt?):  // reason: user | idle | keyExpired | banned | userDeleted | startFailed | orphan | groupsChanged
  findOneAndUpdate({_id, state ∈ {starting, running}, startedAt?}, {$set: {state: "stopping"}})
                                       // with startedAt: only the start the caller judged (reaper, membership hook)
  POST /containers/scantor-editor-<userId>/stop?t=10 ; DELETE …?force=true
  delete every apikey {referenceId: userId, configId: "editor"}
  unlink the socket file; close the user's proxy agent and all open WebSockets (§8)
  $set {state: "stopped", stoppedAt: now, containerId: null, containerName: null, apiKeyId: null, apiKeyExpiresAt: null}
```

Stop triggers:

| Trigger | Path |
|---|---|
| `DELETE /api/editor` (`stopEditor`) | API, immediately |
| ban (`banUser`) | API, immediately (cookies of the user are rejected at once anyway, §8.4) |
| user deletion (`userPurge` job) | before deleting the workspace and home (`purge`, §9.4) |
| removal from a group (`removeGroupMember`), deletion of a group (`groupDelete` job) | group membership hook, synchronously in the admin request or the job, when the editor mounts the group (§6.5) |
| idle, key expiry, stuck states, orphans, a mounted group the user left | reaper (§6.4) |

### 6.4 Idle detection and reaper

The editor proxy records activity in memory and in MongoDB:

- `editors.lastActivityAt = now` on every proxied HTTP request (written at most once per 60 s per user);
- every 60 s while the user has at least one open proxied WebSocket.

An open browser tab keeps its WebSocket, so it keeps the editor alive. Closing the tab lets it idle out.

The reaper runs in the `reconciler` component every 60 s under the `reconciler` lock:

| Condition | Action |
|---|---|
| `running` and `lastActivityAt < now − SCANTOR_EDITOR_IDLE_TIMEOUT` | stop (`idle`) |
| `running` and `apiKeyExpiresAt < now + 5 min` | stop (`keyExpired`). The user reopens and gets a fresh key. |
| `starting` for longer than `SCANTOR_EDITOR_START_TIMEOUT` + 30 s, or `stopping` for longer than 2 min | stop again (cleanup) |
| `running` but the container is not running or `/healthz` fails three times in a row | stop (`orphan`) |
| `starting` or `running` with recorded `groups` that are not a subset of the user's current memberships (a group the user left, or one being deleted) | stop (`groupsChanged`); checked after the idle and key-expiry rules |
| a container with `scantor.kind=editor` whose user has no editor in `starting`/`running` | remove the container |
| an apikey with `configId: "editor"` whose user has no editor in `starting`/`running` | delete it |

Every reaper stop is bound to the `startedAt` of the document it judged, so an editor restarted in between (which
mounts the current memberships) is left alone. The groups rule reads memberships only for users whose live editor
mounts at least one group (at most `SCANTOR_EDITOR_MAX_RUNNING` reads); when that read fails, the rule is skipped for
the sweep and counted as an error.

At orchestrator boot the same sweep runs once before the API serves editor sessions.

### 6.5 Group memberships

The mounts of an editor are the memberships of its start (§6.2), and a bind mount outlives a membership. The rules:

| Change | Effect on a starting or running editor |
|---|---|
| the user joins a group | nothing: a running editor is never restarted. `getEditor` reports `restartRequired: true` (the recorded `groups` differ from the caller's memberships of that request), the UI offers "Restart editor", and opening a folder of that group is 409 (§8.3). The next start mounts the group. |
| the user is removed from a group (`removeGroupMember`) | the membership hook (`registerGroupMembershipHook`, `server/plugins/70.editor.ts`, order 50) stops the editor with reason `groupsChanged` before the request answers, when the editor mounts the group or is `starting` without a recorded set (it may be about to mount it); otherwise it keeps running |
| the group is deleted (`groupDelete` job) | the job's `editors` phase runs the same hook for every member before its `workspace` phase purges `groups/<groupId>` (§9.9) |
| the hook did not run or failed | the reaper's groups rule (§6.4) stops the editor within 60 s; a failed hook also fails the removal or the job, and repeating it runs the hook again |

A stop through the hook tears the editor down like every stop (§6.3): the container, the editor key, the socket
file, the proxy connections, the editor's cookies (bound to `startedAt`) and its pending one-time codes. An
ex-member's next API request is already refused (memberships are read per request), so the stop closes the last
path, the mount. `getEditor` returns the recorded `groups` of a starting or running editor (empty otherwise and
while a start has not recorded them) and `restartRequired`.

A start that read its memberships just before a group was marked for deletion fails with 404 `group not found`:
`init` of a group space refuses a group that is missing or being deleted, and it checks that under the space's
exclusive lock, which the `groupDelete` purge also takes (§9.8), so it never re-creates `groups/<groupId>` after the
purge.

Known gap: a stop that runs in another process than the start (the `groupDelete` job in the reconciler stopping an
editor the `api` component is starting) can be followed by the container create of that start; the reaper removes
that orphan container within 60 s, and until then it has no key, cookie or session.

## 7. The editor API key

| Property | Value |
|---|---|
| storage | better-auth `apikey`, `configId: "editor"`, `referenceId: userId`, name `editor`, prefix `sk_scantor_editor_` ([auth](auth.md) §8.1), hashed |
| lifetime | minted at every editor start, `expiresIn` = `SCANTOR_EDITOR_API_KEY_TTL`; deleted at every stop, ban and user deletion. At most one exists per user. |
| visibility | `listApiKeys?configId=editor` shows it to its owner. It cannot be created through the API. |
| privileges | the owner's user principal with these restrictions, enforced by the auth middleware ([auth](auth.md)): **never admin** (admin-only operations answer 403 `adminRequired`, even for admins), not accepted by `createEditorSession` (403 `forbidden`), `createApiKey` or other session-only routes, and rejected on `/api/auth/*` like every API key ([auth](auth.md) §5.2). On `/mcp` it is accepted at level `write` only, so agents inside the editor can use MCP ([mcp](mcp.md) §3.7). |
| exposure | It is in the editor's environment, so any code the user runs in the editor (terminal, extensions, trusted workspace tasks) can read it. That is equivalent to the user's own access to their own resources and those of their groups, and the restrictions above cap it. |

## 8. The editor origin and proxy

### 8.1 Listener and Host check

The editor origin is served by a **dedicated HTTP listener inside the orchestrator process on container
port 3001**. A Nitro plugin starts it with `node:http` `createServer` plus an `upgrade` handler. Compose
publishes it as `${SCANTOR_BIND_ADDRESS}:${SCANTOR_EDITOR_PORT}:3001`, and Traefik routes
`editor.<domain>` to it ([deployment](deployment.md)). It runs where the `api` component runs.

| Listener | Accepts `Host` | Serves |
|---|---|---|
| dashboard (3000, Nitro) | anything except the editor host, which gets 421 Misdirected Request (so does a tunnel host/peer mismatch, [auth](auth.md) §4.5) | UI, `/api`, `/mcp`; never editor routes |
| editor (3001) | only the host (and port) of `SCANTOR_EDITOR_URL`; everything else gets 421 | `/_auth` and the proxy; nothing else (no `/api`, no assets) |

- The orchestrator refuses to start when `SCANTOR_EDITOR_URL` and `SCANTOR_PUBLIC_URL` have the same
  origin ([deployment](deployment.md) §8.2), or when the host (port included) of the tunnel URL
  `SCANTOR_TUNNEL_URL` equals that of either.
- The editor is never served through the tunnel: cloudflared reaches only the dashboard listener, and there
  every `/api/editor/*` request through the tunnel answers 404 `notFound`, so no handoff (§8.3) starts from the
  tunnel origin ([deployment](deployment.md) §10.2).
- The `Host` header is used as sent. Traefik preserves it, and `X-Forwarded-Host` is never trusted.
- Listener settings: `requestTimeout: 0` (uploads into the editor), `headersTimeout: 60000`. In
  development the plugin retries `listen` on `EADDRINUSE` for 10 s, because Nitro reloads.

### 8.2 Routes on the editor origin

| Route | Auth | Behaviour |
|---|---|---|
| `GET /_auth?code=<code>` | one-time code | Redeem the code (§8.3). Set the cookie and answer 302 to `/?folder=<the code's folder>` (a task or script folder, §8.3), or without a folder to `/?workspace=/home/coder/.local/share/scantor/scantor.code-workspace` when the editor mounts group workspaces and `/?folder=/home/coder/workspace` otherwise, with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. Invalid or expired code: 401 page. More than 30 failures per minute per client IP: 429. |
| everything else, HTTP | `scantor_editor` cookie | Editor `running`: proxy (§8.6). `starting`: a small HTML "Starting your editor…" page with `<meta http-equiv="refresh" content="2">` (503, `Retry-After: 2`). `stopped`/`stopping`: a 410 page linking to `SCANTOR_PUBLIC_URL`. Missing or invalid cookie: a 401 page linking to `SCANTOR_PUBLIC_URL`. |
| everything else, WebSocket upgrade | cookie + `Origin` check | §8.7 |

code-server is served at the **root** of the editor origin. There is no path prefix, so there is no
prefix stripping and no trailing-slash redirect, and code-server's relative URLs work as is.

### 8.3 One-time-code handoff

```
dashboard (session or default API key)          orchestrator                         editor origin
 POST /api/editor/session {open?|openScript?, group?} ►  resolve the folder; ensure editor (starting/running)
                                               the folder's group mounted? else 409 restartRequired
                                               code := "sec_" + base64url(32 random bytes)
                                               codes[code] = {userId, open: <absolute folder> | null, expiresAt: now+60s}
                          ◄── {url: "<SCANTOR_EDITOR_URL>/_auth?code=<code>", expiresAt, editor}
 navigate (new tab) or <iframe src=url> ─────────────────────────────────────────►  GET /_auth?code
                                               consume codes[code] (single use)
                                               cookie := sign(userId, editors.startedAt, now+12h)
                                               ◄── 302 /?folder=…  Set-Cookie: scantor_editor=…
```

- Codes (`sec_` + base64url of 32 random bytes, [auth](auth.md) §12) live in an in-memory map of the
  `api` component. They are single use, expire after 60 s, and are swept every minute.
- `open` is a task name and `openScript` a script name (validated slugs, mutually exclusive, 400 when both are
  given), each either bare or qualified as `<group>/<name>` (at most 129 characters; the group part is a group
  name, never an id), or absent. `group` (a group id or name) selects the group of a bare name; it is 400 without
  `open`/`openScript` and together with a qualified name. The lookup (`resolveEditorFolder`,
  `server/services/editor/open.ts`) is by name and by **membership only**: a bare name only in the caller's personal
  space, a group name only in a group the caller is a current member of, never by id and never with admin power
  (the editor mounts nothing else). An unknown name is 404 (`task not found`, `script not found`), and so is a
  group the caller is not a member of, an admin included, or one being deleted (`group not found`). The folder is
  built from the stored names with the one (kind, name) → folder mapping, never taken from input:
  `/home/coder/workspace/<task>`, `/home/coder/workspace/.scripts/<script>`,
  `/home/coder/groups/<group>/<task>`, `/home/coder/groups/<group>/.scripts/<script>`, or none (the landing of
  §8.2). Opening the task folder gives each language server the right project root (`pyproject.toml`, `go.mod`,
  `tsconfig.json`).
- A folder of a group that the starting or running editor does not mount (the caller joined the group after the
  start, §6.5) is 409 `invalidState` with `details: {state, restartRequired: true, group: {id, name}}` ("restart
  the editor to open its folders"), checked after the editor was started or found running. A start that has not
  recorded its groups yet mounts every current group, so it passes.

### 8.4 The `scantor_editor` cookie

Value: `v1.<userId>.<editorStartedAtMs>.<expiresAtMs>.<mac>`, where
`mac = base64url(HMAC-SHA256(key("editor-cookie"), "v1.<userId>.<editorStartedAtMs>.<expiresAtMs>"))`
([architecture](architecture.md) §9).

Attributes: `HttpOnly; Path=/; SameSite=Lax; Max-Age=43200` (12 h), plus `Secure` when
`SCANTOR_EDITOR_URL` is https. There is no `Domain` attribute (host-only).

On every request and upgrade the cookie is valid only if:

1. it parses and the MAC matches (constant-time compare);
2. `expiresAt > now`;
3. the user exists and is not banned (cached ≤ 30 s, the same cache as the auth middleware);
4. the user's editor is `starting` or `running` with `startedAt == editorStartedAtMs` (cached ≤ 5 s).
   Stopping or restarting an editor therefore invalidates all its cookies.

The editor origin accepts **no other credential**: no dashboard session, no API key, no
`Authorization` header.

### 8.5 Safe socket connect

The user controls the contents of their socket directory. They could replace `code.sock` with a symlink,
for example to `/var/run/docker.sock` or to another user's socket, both of which exist in the
orchestrator's mount namespace. A plain `connect(path)` follows symlinks and cannot be checked without a
race. The proxy therefore connects through a file descriptor that pins the inode:

```ts
const O_PATH = 0o10000000;                                  // Linux, same value on amd64 and arm64
function connectEditorSocket(userId: string): net.Socket {
  const path = `/run/scantor/editor-sockets/${userId}/code.sock`;   // userId: validated uuid; the parent
  const fd = fs.openSync(path, O_PATH | fs.constants.O_NOFOLLOW);   // directory is not user-writable
  const st = fs.fstatSync(fd);
  if (!st.isSocket() || st.uid !== 1000) { fs.closeSync(fd); throw new EditorUnavailable(); }
  const sock = net.createConnection({ path: `/proc/self/fd/${fd}` });   // connects to exactly that inode
  const close = () => { try { fs.closeSync(fd); } catch {} };
  sock.once("connect", close); sock.once("error", close);
  return sock;
}
```

With `O_PATH | O_NOFOLLOW`, a symlink is opened as the link itself, so `fstat` reports
`S_IFLNK` and the connection is refused. Connecting through `/proc/self/fd/<n>` reaches the pinned socket
inode (verified in `node:26-alpine` on arm64: a real socket connects, a planted symlink to the Docker
socket is rejected). The per-user directory itself sits in the volume root, which no editor can write to.
The orchestrator runs as root in its container, so it may connect to the 0600 socket.

### 8.6 HTTP proxy

Each user has an `http.Agent` (keep-alive, `maxSockets` 16) whose `createConnection` is
`connectEditorSocket(userId)`. The agent is destroyed when the editor stops.

| Direction | Rule |
|---|---|
| request line | method and path+query unchanged (code-server is at the root) |
| request headers removed | `cookie`, `authorization`, `proxy-authorization`, `x-api-key`, every `x-scantor-*`, `forwarded`, `x-forwarded-*`, `x-real-ip`, and hop-by-hop headers (`connection`, `keep-alive`, `proxy-connection`, `te`, `trailer`, `transfer-encoding`, `upgrade`) |
| request headers kept | everything else, including `host` (unchanged: code-server compares `Origin` with `Host`), `origin`, `user-agent`, `accept*`, `content-*`, `if-*`, `range` |
| bodies | streamed both ways (`pipe`), never buffered; no size cap beyond the editor's own |
| response headers removed | `set-cookie` (nothing on the editor origin may set cookies except `/_auth`; this also keeps code-server or extensions from shadowing `scantor_editor`) and hop-by-hop headers |
| response headers added | §8.8 |
| errors | connect failure → 502 page (and the reaper's health check notices); client abort → destroy upstream |

### 8.7 WebSocket relay

On the listener's `upgrade` event:

```
1. Host must be the editor host                      else "HTTP/1.1 421" + close
2. cookie valid (§8.4)                               else "HTTP/1.1 401" + close
3. Origin header == origin of SCANTOR_EDITOR_URL     else "HTTP/1.1 403" + close   (cross-site WS hijacking)
4. editor running; open WebSockets of the user < 32  else 503 / 429 + close
5. up := connectEditorSocket(userId)
6. write to up: "<METHOD> <path+query> HTTP/1.1\r\n" + filtered headers (§8.6 rules, keeping
   connection: Upgrade, upgrade: websocket, sec-websocket-*, origin, host) + "\r\n" + head
7. up.pipe(client); client.pipe(up)                  byte-level relay (code-server's own status line and
                                                     frames pass through unchanged)
8. close, end (FIN) or error on either side flushes the last bytes and closes both sides (code-server
   does not close its side after the browser's FIN, so half-close is not supported); decrement the open
   count; record activity
```

The byte-level relay was verified with code-server behind a raw Node proxy in Chromium (research). The
Host is preserved, so code-server's own origin check passes.

### 8.8 Response headers on the editor origin

Every response from the editor listener (proxied, `/_auth`, error pages) gets:

| Header | Value |
|---|---|
| `Content-Security-Policy` | `frame-ancestors 'self' <origin of SCANTOR_PUBLIC_URL>`, added as an **additional** header. code-server's own CSP header is kept unchanged; browsers enforce both. `'self'` is required because code-server frames its own origin (web worker extension host, webviews) and `frame-ancestors` checks every ancestor; it lets only the editor origin frame itself. The listener's own pages (401, 410, 503, …) are static HTML without scripts and carry a second restrictive policy (`default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`). |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `same-origin` (`no-referrer` on `/_auth`) |
| `Strict-Transport-Security` | `max-age=31536000` when `SCANTOR_EDITOR_URL` is https |
| `Cache-Control` | `no-store` on `/_auth` and error pages |

### 8.9 Embedding, cookies and localhost

- The dashboard embeds the editor in an iframe (`allow="clipboard-read; clipboard-write"`) and always
  offers "Open in new tab" ([ui](ui.md)). With Traefik, `editor.<domain>` and `<domain>` are
  **same-site**, so the cookie set inside the iframe is a first-party cookie. If an operator puts the
  editor on a different registrable domain, browsers block the cookie in the iframe and only the new tab
  works.
- Without Traefik (`http://localhost:3000` and `http://localhost:3001`), cookies are **not port-scoped**.
  The dashboard session cookie is also sent to port 3001, and `scantor_editor` to port 3000. This is
  harmless:
  - the editor listener never accepts the session cookie and strips it before proxying;
  - the dashboard never accepts `scantor_editor` as a credential;
  - the dashboard's `Origin` check rejects mutations whose `Origin` is the editor origin
    ([api](api.md) §1.2);
  - cross-origin reads are blocked by CORS.
- Same-site requests from the editor origin to the dashboard carry the dashboard's Lax cookie only on
  localhost. With Traefik the session cookie is host-only on `<domain>` and never reaches
  `editor.<domain>`.

### 8.10 What a malicious workspace can and cannot do

| Attempt | Result |
|---|---|
| JS in a webview or a served workspace file calls the dashboard API | different origin: no session cookie with Traefik; on localhost the Origin check blocks mutations and CORS blocks reads |
| read `scantor_editor` | HttpOnly |
| reach another user's editor | the cookie maps to exactly one user; sockets are only reachable through the proxy; no TCP listener exists |
| reach the Docker socket or another user's socket through a symlink | §8.5 |
| set cookies on the editor origin | `Set-Cookie` is stripped |
| frame the editor on a third-party site | `frame-ancestors 'self' <dashboard origin>` |
| use the editor API key | possible from inside the user's own editor, with that user's non-admin rights (§7) |
| a group member plants code in a group folder (`.vscode/` settings, a `.venv`, task code, a symlink) | the folder is shared like a repository the members collaborate on: the code runs in another member's editor, with that member's editor key, once that member runs it or trusts the folder. Workspace trust stays on, but it is granted per folder path, not per content: trusting the multi-root window trusts every group folder in it, and changes another member makes there later are trusted as well. A symlink resolves in the viewer's own mount namespace (§3). Members are chosen by admins; leaving a group stops the editor (§6.5). |

## 9. Workspace helpers

### 9.1 Principles

- The orchestrator process never opens, reads, writes, extracts or packs workspace content, uploaded
  archives or git repositories. Every such operation is one run of `scantor workspace <op>` in a
  throwaway container ([architecture](architecture.md) D13).
- A helper sees **one** space's workspace subpath (`<userId>` or `groups/<groupId>`), or no volume at all; only the
  directory operations `prepare`, `init`, `purge` and `move` see whole volumes and never read content (§9.2). It has
  no network (git operations: `scantor-egress` only), and holds no secret except, for git operations, the token of a
  git credential of the task's own space ([tasks](tasks.md) §14).
- Every helper call names the **space** whose workspace it acts on and, for work a user requested, the **acting
  user** (`HelperTarget {space, actorId?}`, `server/services/helpers/space.ts`, the only TS mapping from a
  document's `spaceId`/`groupId` to its subpath). Locks and the `init` cache are per space, slots per acting user
  (§9.8).
- Data moves only over stdin/stdout. No files are shared with the orchestrator.
- Every operation is idempotent or atomic. A crash or timeout never leaves a half-replaced task folder
  (§9.6).

### 9.2 Container profile

Equivalent `docker run` (the runner uses the Engine API: create with `OpenStdin`, `StdinOnce`,
`AttachStdin/Stdout/Stderr`, `Tty: false`; attach; start; write stdin and close it; read the
demultiplexed stdout and stderr; wait; remove):

```sh
docker run -i --name scantor-h-<uuid> \
  --label traefik.enable=false --label com.docker.compose.project=scantor-managed --label com.docker.compose.service= \
  --label scantor.managed=true --label scantor.kind=helper --label scantor.user=<actorId> --label scantor.op=<op> \
  --user 1000:1000 --read-only --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m \
  --cap-drop ALL --security-opt no-new-privileges \
  --pids-limit ${SCANTOR_HELPER_PIDS_LIMIT} --memory ${SCANTOR_HELPER_MEMORY_LIMIT} \
  --memory-swap ${SCANTOR_HELPER_MEMORY_LIMIT} --cpus 1 \
  --network none \
  --log-driver none \
  --mount type=volume,src=scantor-workspaces,dst=/workspace,volume-subpath=<userId | groups/<groupId>> \
  -e HOME=/tmp \
  --entrypoint /usr/local/bin/scantor \
  ${SCANTOR_IMAGE_PREFIX}scantor:${SCANTOR_IMAGE_TAG} workspace <op> [flags]
```

| Aspect | Value | Exceptions |
|---|---|---|
| image | `${SCANTOR_IMAGE_PREFIX}scantor:${SCANTOR_IMAGE_TAG}` (static binary + git) | – |
| user | `1000:1000` | `prepare`: `0:0` with `--cap-add CHOWN --cap-add FOWNER` |
| network | `none` | `git-clone`, `git-pull`: `scantor-egress` (its bridge is in the built-in node's opt-out table, so a git host whose address is opted out is unreachable, [nodes](nodes.md) §9.3) |
| mounts | `scantor-workspaces` subpath of the space (`<userId>` or `groups/<groupId>`) at `/workspace` (profile `space`) | `list --archive`, `read --archive`: no mount (`none`). `prepare`, `init --user`, `purge --user`: whole `scantor-workspaces` at `/volumes/workspaces` and whole `scantor-editor-home` at `/volumes/editor-home` (`volumes`). `init --group`, `purge --group`, `move`: only the whole `scantor-workspaces` at `/volumes/workspaces` (`workspacesVolume`; a rename across two subpath mounts of one volume fails with `EXDEV`, so `move` needs the volume). |
| label `scantor.user` | the acting user | system work on a personal space (GC, purges): that space's user; system work on a group space and `prepare`: absent |
| limits | `SCANTOR_HELPER_MEMORY_LIMIT`, `SCANTOR_HELPER_PIDS_LIMIT`, 1 CPU, wall clock `SCANTOR_HELPER_TIMEOUT` (the runner kills and removes on expiry, and when its caller is cancelled, such as the snapshot of a cancelled test run) | – |
| logging | driver `none`; the output is read through attach | – |
| removal | always removed explicitly after `wait`, or after the timeout kill. `AutoRemove` is not used (it races with `wait`). The boot sweep removes leftover `scantor.kind=helper` containers. | – |

Limits are passed as flags, never through the environment: `--max-files` (`SCANTOR_TASK_MAX_FILES`),
`--max-bytes` (`SCANTOR_TASK_MAX_BYTES`), `--max-workspace-bytes` (`SCANTOR_WORKSPACE_MAX_BYTES`) and,
for `extract`, `--max-pack-bytes` (`SCANTOR_TASK_MAX_PACK_BYTES`).

### 9.3 I/O protocol

| Stream | Content |
|---|---|
| stdin | operation input: a tar.gz (`extract`, `list --archive`, `read --archive`), a JSON document (`write-files`), or closed at once |
| stdout | operation output: exactly **one JSON document** for every operation, except `snapshot` without `--hash-only`, which writes the tar.gz pack |
| stderr | NDJSON events: `{"type":"log","level":"info","msg":"…"}` (level `info` or `warn`); for `snapshot`, a final `{"type":"summary","packSha256":"…","packBytes":n,"fileCount":n,"bytes":n}`; on failure, a final `{"type":"error","error":{"code":"…","message":"…","path":"…","details":{…}}}` |
| exit code | 0 success · 1 user error (the error line explains it; flag and argument errors are `invalidArgument` with exit 1, never cobra's usage text) · 2 internal error · other values (signals, OOM 137) = internal |

The runner caps stdout JSON at 8 MiB and stderr at 1 MiB. It never logs stdout or stdin content, and it
redacts the git credential from any message.

Error codes and their API mapping:

| Helper `error.code` | API error |
|---|---|
| `invalidPath` | 422 `invalidPath` (`details.path`) |
| `invalidArgument` | 400 `badRequest` |
| `tooManyFiles`, `tooLarge`, `workspaceFull` | 413 `payloadTooLarge` (`details: {limit, actual?}`) |
| `notFound` | 404 `notFound` |
| `exists` | 409 `alreadyExists` |
| `manifestInvalid` | 422 `manifestInvalid` (`details.errors: BuildError[]`) |
| `workspaceDirty` | 409 `workspaceDirty` |
| `gitFailed` (also git timeouts) | 422 `gitFailed` (credentials redacted) |
| `gitDiverged` | 409 `gitDiverged` |
| `internal`, timeout of a non-git operation, unparseable failure | 500 `internal` (logged with the stderr tail) |

### 9.4 Operations

All task-scoped operations take `--task <name>` (a slug; the folder `/workspace/<name>`). `list`, `read`,
`write-files` (`--create` also creates `.scripts/` without following symlinks), `delete-files` (also `--path ""`),
`snapshot`, `commit` and `scaffold` take `--script <name>` instead (the folder `/workspace/.scripts/<name>`;
exactly one of the two). One function maps (kind, name) to the folder (`internal/workspace/folder.go`), checks
every path component with `lstat` and opens it through `os.Root`. "Summary" means `{packSha256, fileCount, bytes}`
of the folder, computed with the same `pack` code as `scantor task pack` ([tasks](tasks.md)). The orchestrator
copies every summary into the task's or script's `workspace` cache ([data model](data-model.md) §4.1, §4.18).

| Op | Flags | stdin | stdout | Effect |
|---|---|---|---|---|
| `prepare` | – | – | `{"volumes": [{"volume": "workspaces", "shared": false}, {"volume": "editor-home", "shared": false}]}` | The only root helper (CHOWN, FOWNER). Gives the roots of both volumes to 1000:1000 with mode 0711, so `init` and `purge` run as 1000:1000. Where the filesystem refuses `chown` (NFS under rootless Docker) the root gets mode 1777 instead (sticky, like `/tmp`), the volume is `shared` and a warning is logged. The orchestrator runs it once per process, before the first `init` or `purge`, and again after a failure. Reads no content. |
| `init` | exactly one of `--user <userId>` and `--group <groupId>` | – | `{"created": ["workspaces/<id>", "editor-home/<id>"]}`; with `--group` `{"created": ["workspaces/groups/<id>"]}` (empty when it existed) | `--user`: creates `<id>` in both volumes if missing (1000:1000, 0700), `<id>/.scantor-staging` (0700) in the workspace and the empty mountpoint `<id>/groups` in the editor home (an existing directory is kept as it is, since it may be a mountpoint the container runtime created; a non-directory is replaced; never listed in `created`). `--group`: creates `groups/` and `groups/<id>` (1000:1000, 0700) with `groups/<id>/.scantor-staging` (0700) in the workspaces volume only. On a shared volume (sticky root) `<id>` and `groups/` get mode 0755: the rootless Docker daemon runs as the host user without DAC override there and must open the directory to mount it as a subpath. An existing entry must be a real directory; owner and mode are fixed, and `chown`/`chmod` run only when they differ. Reads no content. Neither or both flags: `invalidArgument`. |
| `purge` | exactly one of `--user <userId>` and `--group <groupId>` | – | `{"removed": [...]}` | `--user`: removes `<id>` from both volumes; `groups/` is never touched. `--group`: removes `groups/<id>` from the workspaces volume, untracked folders members created in their editors included; other groups and user directories stay. Both use Go `os.RemoveAll`, which never follows symlinks. Running without DAC override, it gives every directory below the removed one mode 0700 and tries again when the first attempt is refused, so directories locked in an editor cannot block it. Reads no content. |
| `move` | `--from <space>`, `--to <space>` (`user:<uuid>` or `group:<uuid>`, different, both validated), `--task <name>` or `--script <name>`, `--max-workspace-bytes` | – | `{"moved": true \| false}` | Moves a task or script folder from one space's workspace into another's (moving a task or script, [tasks](tasks.md) §13.1, [scripts](scripts.md) §6.10). Mounts the whole workspaces volume and therefore never trusts a path: every component of both paths is opened with `O_NOFOLLOW \| O_DIRECTORY` relative to its checked parent directory descriptor, the target `.scripts` is created (0755) without following symlinks when needed, and the rename is `renameat2(RENAME_NOREPLACE)` between the two parent descriptors (on a filesystem that rejects the flag: check, then rename). Errors: `exists` (any entry of that name in the target, also an empty or untracked folder; never replaced), `notFound` (in neither space), `invalidPath` (a symlink or non-directory in either path, also a symlinked `.scripts`), `workspaceFull` (`details: {limit, actual}`: the target workspace without its staging plus the folder would exceed the cap), `invalidArgument`. Idempotent: the source gone and the target present is `{"moved": false}`. Measures sizes with `lstat` only and reads no content; messages never contain space ids. Linux only (the binary's other builds answer `internal`). |
| `list` | `--task`, `--path` (default `""`), `--recursive` (default true), `--max-entries 5000` | – | `{"entries": [{path, type: "file"\|"dir"\|"symlink", size, mode}], "truncated": bool}` | Sorted by path, `lstat` only (symlinks are listed, never followed). |
| `list --archive` | `--path`, `--recursive`, `--max-entries` | tar.gz (a revision snapshot streamed from S3) | same | for `listTaskFiles?revision=`. `--path` follows the path rules of §9.5; the snapshot's entries follow the pack's ([tasks](tasks.md) §2), so an entry deeper than 32 levels or below a folder named `.scantor-staging` is listed and never fails the request. |
| `read` | `--task`, `--path`, `--max-bytes 1048576` | – | `{path, size, sha256, encoding: "utf8"\|"base64", content, truncated}` | `sha256` covers the whole file. The content is cut at `--max-bytes`. `utf8` when the file is valid UTF-8 without NUL, else `base64`. A symlink or directory gives `invalidPath`. |
| `read --archive` | `--path`, `--max-bytes` | tar.gz | same | for `readTaskFile?revision=`; the path rules as for `list --archive` |
| `write-files` | `--task`, `--create` (allow creating the task folder) | `{"files": {"<path>": "<utf-8>" \| {"base64": "…"}}}` (≤ 200 files; the validated API body) | `{"written": [paths], "workspace": summary}` | Path rules (§9.5). Parents are created (0755). Each file is written to a temp file in the same directory, then renamed (0644). Caps are checked before writing: `--max-files` and `--max-bytes` count what the pack of the folder after the write contains (no `.git/` or `.scantor/`, and nothing its `.dockerignore`, as written by the request, excludes, so an ignored `node_modules/` does not count); `--max-workspace-bytes` counts every byte on disk. |
| `delete-files` | `--task`, `--path`, `--recursive` | – | `{"deleted": [paths], "workspace": summary \| null}` | Never deletes through a symlinked parent; deleting a symlink removes the link. `--path ""` with `--recursive` removes the whole task folder (task deletion; `workspace: null`); deleting a missing task folder this way succeeds with `deleted: []`, so a retried `taskDelete` job is idempotent. `deleted` lists at most 5000 paths, the deleted directory first. |
| `scaffold` | `--task`, `--language`, `--template`, `--description`; or `--script`, `--language`, `--description` (no template) | – | `{"workspace": summary}` | Renders the embedded scaffold ([tasks](tasks.md); for a script the language row's `script.scaffold`, [scripts](scripts.md) §3) into the folder, which must not exist or be empty (`exists`). |
| `extract` | `--staging <id>`, `--max-pack-bytes`, `--kind task\|script` (default `task`) | a tar.gz (the upload stream) or a zip archive (detected by its magic bytes; buffered in memory up to `--max-pack-bytes`) | `{"staging": "<id>", "manifest": {…normalised…}, "summary": {packSha256, fileCount, bytes}}` | Extracts into `/workspace/.scantor-staging/<id>/tree` with the archive rules of §9.5, validates `scantor.yaml` (strict schema) and reports the manifest; with `--kind script` it looks for `scantor-script.yaml` and checks it with rules S1–S6 ([scripts](scripts.md) §2.3). `manifestInvalid` (naming the manifest file) when it is missing or invalid. |
| `git-clone` | `--url`, `--ref`, `--path`, `--staging <id>`, `--allow-private` | – | `{"commit": "<sha>", "candidates": [{path, name, language, valid, errors, rejection, summary}]}` | Shallow fetch into staging, then every `scantor.yaml` under `--path` is found and validated (§9.7). `errors` lists every problem as a BuildError. `rejection` is the first problem that is not about the manifest, as the error object of a failed helper (`{code, message, path?, details?}`): `invalidPath` for a symlink, a special file or a path rule (`path` inside the candidate folder), `tooManyFiles` or `tooLarge` for a cap; `null` when the candidate is valid or only its manifest is invalid. The orchestrator answers an invalid candidate with its `rejection`, mapped as in §9.3, and with `manifestInvalid` otherwise. |
| `git-pull` | `--task`, `--url`, `--ref`, `--path`, `--base-commit`, `--staging <id>`, `--allow-private` | – | `{"commit", "previousCommit", "fastForward": bool, "changed": bool, "candidate": {path, name, language, valid, errors, rejection, summary}, "current": summary \| null}` | Fetches the ref into staging, checks ancestry and reports the current workspace summary (§9.7). The candidate is reported as for `git-clone`. |
| `commit` | `--staging <id>`, `--from <relpath>` (default: the staging root), `--task` or `--script`, `--expect <sha256\|absent\|any>` | – | `{"task"` (or `"script"`), `"changed": bool, "previousPackSha256": string \| null, "workspace": summary}` | Atomic replace of the task folder from staging (§9.6). Without `--from` the staging directory is then removed; with `--from` the rest of the staging tree is kept for further commits of the same checkout, and the orchestrator ends with `discard` (git import with several candidates, git pull). |
| `discard` | `--staging <id>` | – | `{}` | Removes the staging directory. |
| `snapshot` | `--task`, `--hash-only` | – | the tar.gz pack, or the summary JSON with `--hash-only` | Deterministic pack of the task folder. Symlinks are stored as symlinks and never dereferenced; `.git/` and `.scantor/` are excluded ([tasks](tasks.md)). The consumer verifies `packSha256` against its own hash of the stream. |

### 9.5 Path rules and caps

Every path in requests, archives and file maps must satisfy all of these:

- relative and `/`-separated; valid UTF-8; no NUL, no backslash, no leading `/`;
- no empty, `.` or `..` segments;
- each segment ≤ 255 bytes, whole path ≤ 1024 bytes, depth ≤ 32;
- not inside `.scantor-staging`.

Writes never pass through a symlink: every existing component is checked with `lstat`, and a symlink
gives `invalidPath`.

Archive rules (`extract`, and the source tree of `commit`):

| Rule | Detail |
|---|---|
| entry types | regular files and directories only. Symlinks, hardlinks, character and block devices, FIFOs and contiguous files are rejected (`invalidPath`). PAX and GNU long-name headers are consumed. |
| duplicates | a path that appears twice is rejected (`invalidPath`) |
| ownership and modes | tar uid/gid are ignored (files are owned by 1000:1000); files get 0644, or 0755 when any executable bit is set; directories get 0755 |
| top-level directory | if `scantor.yaml` is not at the root but every entry is under one directory that contains it (GitHub tarball style), that directory is stripped |
| caps, counted while streaming | compressed bytes ≤ `--max-pack-bytes` (the API also caps the stream), entries (files, directories and symlinks, the unit the pack counts for `SCANTOR_TASK_MAX_FILES`) ≤ `--max-files`, uncompressed bytes ≤ `--max-bytes` (gzip-bomb safe), and the whole workspace of the space after the operation ≤ `--max-workspace-bytes` (each personal and each group workspace has its own cap) |
| hard excludes | `.git/` and `.scantor/` are dropped at any depth, as the pack does ([tasks](tasks.md) §9.2) |
| git sources | `.git/` is never copied into a task folder; a symlink in the selected subtree is `invalidPath` ("symlinks are not supported in imported tasks", `details.path` inside the task folder), also when the manifest is valid; a candidate over the caps is `payloadTooLarge` |

Task folders created by upload or import therefore contain only regular files and directories. Users
can still create symlinks in their editor; snapshots keep them and BuildKit resolves them inside the
context ([tasks](tasks.md)).

### 9.6 Staging and atomic commit

```
/workspace/
  echo/                         task folders (one per task name)
  .scantor-staging/<id>/tree/   extract / git-clone / git-pull output
  .scantor-staging/<id>/old/    the previous task folder during commit
  .scantor-staging/.tmp-<id>/   scratch space of one helper run (the pack spool, up to the task's size;
                                a helper's /tmp is a 64 MiB tmpfs), removed when the run ends
```

`commit` (under the space's exclusive lock, §9.8):

```
src := staging/<id>/tree[/<from>]; validate src (archive rules, caps)
cur := exists(/workspace/<task>) ? pack(/workspace/<task>).sha256 : "absent"
new := pack(src).sha256
if --expect ∉ {any, cur} and cur != new → error workspaceDirty {details: {current: cur, expected}}
if cur == new and holds(/workspace/<task>, src) → changed = false (nothing moves)
else:  rename /workspace/<task> → staging/<id>/old   (skipped when absent)
       rename src → /workspace/<task>                 (same filesystem: atomic)
       remove staging/<id>
```

- The orchestrator decides on conflicts **before** `commit` and passes the current workspace hash it based
  that decision on as `--expect`, so an edit that lands between the decision and the commit still fails
  with `workspaceDirty`:
  - upload: the current hash comes from `snapshot --hash-only` (`absent` when the task folder does not
    exist). There is no conflict when the folder is absent or the current hash equals the uploaded hash,
    `latestRevision.packSha256` or `tasks.workspace.lastSyncSha256`; otherwise the API answers 409
    `workspaceDirty` and runs `discard` ([tasks](tasks.md) §13, [api](api.md) §5.3). With `force=true` the
    expected value is `any`. A **new** task or script uploaded into a **group** space commits with `absent`: a
    folder of that name without a document there is most likely another member's work in progress, so it is 409
    `workspaceDirty` (the new document is removed again) unless `force=true`. A new personal task or script keeps
    `any` (a folder without a document there is debris of a crashed request); a new personal task commits with
    `absent` while a task of that name is being moved out of that space (its folder is about to move).
  - git import: `absent` (a new task folder).
  - git pull: `current.packSha256` reported by `git-pull` (`absent` when `current` is null), or `any` with
    `force=true` (§9.7).
- A workspace identical to the new content is never a conflict (`cur == new` above).
- Equal pack hashes say nothing about the files `.dockerignore` excludes (a `README.md` or `docs/`), so
  `holds` compares those entries of `src` (type, execute bit, content) with the task folder. Entries only
  the task folder has (an installed `node_modules/`) do not count, so a commit that brings nothing new
  keeps them; a commit that changes any file replaces the whole folder.
- After a successful upload, git import or git pull `commit`, the orchestrator sets
  `tasks.workspace.lastSyncSha256` to the committed hash. Editor and file-route writes never set it.
- Every helper run first deletes staging directories older than 1 h, so staging left behind by crashed
  requests disappears on its own.
- Open editors see the folder replaced (file watchers), which is the expected behaviour.

### 9.7 Git operations

Both git operations run on `scantor-egress` with this environment and these options. Every git command
runs inside the staging tree with `GIT_CEILING_DIRECTORIES` set to its parent, so git never finds a
repository above it. During fetch and checkout the staging directory is measured every 250 ms, and git is
stopped with `workspaceFull` once it exceeds the room left below `--max-workspace-bytes` (the exact cap
check after checkout remains).

| Item | Value |
|---|---|
| environment | `HOME=/tmp`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`, `GIT_ALLOW_PROTOCOL=https`; with a credential: `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.https://<host>/.extraheader`, `GIT_CONFIG_VALUE_0=Authorization: Basic <base64(username:token)>` |
| `-c` options | `protocol.file.allow=never`, `http.followRedirects=false`, `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `submodule.recurse=false`, `fetch.recurseSubmodules=false`, `http.curloptResolve=<host>:443:<ip>` (pins the validated address, so DNS rebinding cannot switch hosts) |
| URL rules | `https://` only; no userinfo; no leading `-`; the host resolves only to public addresses (not loopback, private, link-local, CGNAT or ULA) unless `--allow-private` (`SCANTOR_GIT_ALLOW_PRIVATE=true`). The orchestrator applies the same rules before starting the helper: the syntax rules are `gitUrlProblem` in `orchestrator/shared/schemas/tasks.ts`, shared by the `importGitBody` request schema, the server pre-check and the UI form, which therefore rejects such URLs before sending them. |
| credential | Only a credential of the task's space (the target space of an import) whose `host` equals the URL host exactly is passed (`host[:port]` exactly as in the URL; a credential for another host fails the run with `invalidArgument`), so no member ever runs git with another member's personal token ([tasks](tasks.md) §14). It is decrypted by the orchestrator just before the run ([data model](data-model.md) §4.9). |
| custom CA | When `SCANTOR_CA_CERT` is set on the orchestrator, it is passed to git helpers as `SCANTOR_CA_CERT`. The helper writes the system bundle followed by these certificates to `/tmp/ca-bundle.pem` and sets `GIT_SSL_CAINFO` to it, so the custom CAs are added to the system roots and never replace them (private git servers; the test stack's fixtures server). TLS verification is never disabled. |

`git-clone`:

```
git init staging/<id>/tree && git -C … remote add origin -- <url>
git -C … fetch --depth 1 --no-tags origin <ref>        // a branch, tag, full commit sha or HEAD
git -C … checkout --detach FETCH_HEAD                  // no submodules
commit := git rev-parse HEAD
candidates := every scantor.yaml under tree/<path> (depth ≤ 6, skipping .git and node_modules),
              each validated against the manifest schema and summarised
```

`git-pull`:

```
git init … && fetch --filter=tree:0 --no-tags origin <ref>   // the commit graph without trees or blobs
fastForward := git merge-base --is-ancestor <base-commit> FETCH_HEAD    (false when base is unknown)
checkout --detach FETCH_HEAD (trees and blobs fetched lazily); candidate := tree/<path>
current := summary of /workspace/<task> (or null)
changed := current is null, or candidate.packSha256 != current.packSha256,
           or !holds(/workspace/<task>, candidate)          // a changed file .dockerignore excludes (§9.6)
```

The orchestrator then decides ([api](api.md) §4.8):

| Situation | Result |
|---|---|
| `!fastForward` and not `force` | `discard`, 409 `gitDiverged` ("remote history is not a fast-forward") |
| `current.packSha256 != task.source.git.packSha256` and not `force` | `discard`, 409 `gitDiverged` ("local changes since the last import/pull") |
| `!changed` | `discard`, 200 with `changed: false` |
| otherwise | `commit --from <path> --expect <current.packSha256, or absent when current is null>` (`--expect any` with `force`); then `source.git.{commit, packSha256, pulledAt}` and `workspace.lastSyncSha256` are set to the new commit and pack hash |

### 9.8 Concurrency and locking

- A per-user semaphore of `SCANTOR_HELPER_CONCURRENCY_PER_USER` helpers, taken first and keyed by the **acting
  user** (`user:<actorId>`), so a user's personal and group work share one cap and two members working in one group
  each have their own; system work without an actor uses the space's key (`slotKeyOf`). A request waits up to 30 s
  for one of its slots, then fails with 429 `tooManyRequests` (`details.limit`). One user's slow uploads or git
  clones therefore never hold every global slot.
- A global semaphore of `SCANTOR_HELPER_CONCURRENCY` helpers. A request waits up to 30 s for a slot,
  then fails with 503 `unavailable`.
- `uploadTask` streams the request body into `extract`, which holds its slots while it reads. A body that
  sends nothing for 30 s while none of it is buffered (a stalled client, not a helper still waiting for its
  slot) ends the helper's input and fails the upload with 400 `badRequest`.
- A read/write lock per **space** (`user:<userId>` or `group:<groupId>`, `spaceKey`) in the `api` component, so two
  members writing one group workspace are serialised like one user's requests:
  - exclusive: `write-files`, `delete-files`, `commit`, `scaffold`, `init`, `purge`, `move`;
  - shared: `list`, `read`, `snapshot`, `extract`, `git-clone`, `git-pull`, `discard`.

  Editors write concurrently with helpers. A snapshot taken while a member is saving captures whatever
  is on disk, and the pack hash makes such races visible.
- `move` (`executeMove`) first runs `init` of the target space, then takes the exclusive locks of **both** spaces
  in sorted key order (two opposite moves never deadlock; in-flight snapshots of either space finish first and
  writers of both wait), then one slot of the actor and a global slot.
- `init` runs once per space per orchestrator process (cached by space key), before the first helper of that
  space and, for the user and each mounted group, before every editor start. `init` of a group space first checks,
  under the space's exclusive lock, that the group exists and has no `deletingAt`, and otherwise answers 404 `group
  not found`. So a move into a group that is being deleted fails before any folder is renamed, an editor start that
  raced the deletion mounts nothing, and a `discard` on a deleted group's workspace is a no-op (the purge removed
  its staging directories). A `purge` of a space forgets its
  entry. The first `init`, `purge` or `move` of a process runs `prepare` first. The cache is per process: a group
  purged by the `groupDelete` job in the reconciler stays marked in the `api` process, which is harmless once the
  group is gone.

### 9.9 API operations and their helpers

| API operation | Helper sequence |
|---|---|
| `createTask` | `init` → `scaffold` |
| `uploadTask` | `extract` (stdin = request body) → the orchestrator finds or creates the task by `manifest.name` → `snapshot --hash-only` of the task folder (skipped for a new task) → conflict decision (§9.6) → `commit --expect <current hash \| absent \| any>` and `lastSyncSha256` := uploaded hash, or `discard` and 409 `workspaceDirty` → publish unless `publish=false` (as `publishRevision` below) |
| `importGitTask` | `git-clone` → one valid candidate, or the candidates in `select`: `commit --from <path> --expect absent` per task, then `source.git` and `lastSyncSha256` := the candidate's pack hash → `discard`. Several candidates without `select`: `discard`, return the candidates. |
| `pullGitTask` | `git-pull` → decision (§9.7) → `commit` or `discard` |
| `listTaskFiles`, `readTaskFile` | `list` / `read`; with `revision`: `list --archive` / `read --archive`, stdin streamed from `snapshots/<taskId>/<packSha256>.tar.gz` |
| `writeTaskFiles`, `deleteTaskFile` | `write-files` / `delete-files` |
| `getTaskWorkspace` | `snapshot --hash-only` |
| `downloadTaskWorkspace` | `snapshot` (stdout streamed to the client as `application/gzip`) |
| `publishRevision` (also the publish step of `uploadTask`) | `snapshot` at request time → S3 `snapshots/<taskId>/<packSha256>.tar.gz`, before the revision is inserted; the `revisionBuild` job later streams that S3 object into `scantor task build` and never reads the live workspace ([tasks](tasks.md) §10) |
| `testTask` (`testRun` job) | `snapshot` of the live workspace at job time → `scantor task build` ([tasks](tasks.md) §11.1) |
| `deleteTask` (`taskDelete` job) | `delete-files --path "" --recursive` |
| `createScript` | `init` → `scaffold --script <name> --language <first script language>` (the document is removed again when it fails) |
| `uploadScript` | `extract --kind script` → the orchestrator finds or creates the script by `manifest.name` → `snapshot --script --hash-only` (skipped for a new script) → conflict decision ([api](api.md) §5.3) → `commit --script --expect <current hash \| absent \| any>` and `lastSyncSha256` := uploaded hash, or `discard` and 409 `workspaceDirty` |
| `listScriptFiles`, `readScriptFile`, `writeScriptFiles`, `deleteScriptFile` | `list` / `read` / `write-files` / `delete-files` with `--script` |
| `downloadScriptWorkspace` | `snapshot --script` (streamed as `application/gzip`) |
| `startScriptRun`, `restartScriptRun` | `snapshot --script` at request time → S3 `script-runs/<runId>/source.tar.gz` (through `tmp/snapshots/`), before the run is inserted; the `scriptRun` job builds that object, never the live folder ([scripts](scripts.md) §5) |
| `deleteScript` (`scriptDelete` job) | `delete-files --script <name> --path "" --recursive` |
| `moveTask`, `moveScript` | `init` of the target space → `move --from <space> --to <space> --task <name>` (or `--script <name>`) under both spaces' locks ([tasks](tasks.md) §13.1, [scripts](scripts.md) §6.10); `notFound` (no folder in either workspace) moves the document alone, `exists`, `workspaceFull` and `invalidPath` roll the document back; the tasks and scripts GC repeat the idempotent `move` for a move interrupted by a crash |
| `deleteUser` (`userPurge` job) | stop the editor (§6.3) → `purge --user` (group workspaces stay) |
| `deleteGroup` (`groupDelete` job) | membership hooks stop every member's editor that mounts the group (§6.5) → `purge --group` |
| editor start | `init --user`, then `init --group` per mounted group |

Every operation runs on the workspace of the document's **current** space (`spaceId`/`groupId`, read when the
request or the job runs), on behalf of the requesting user; jobs act for the user who requested them (`job.userId`).

## 10. Security summary

| Threat | Mitigation |
|---|---|
| another tenant (editor terminal, master worker) connects to a victim's code-server | code-server has no TCP listener; the socket is reachable only through the orchestrator proxy with the owner's cookie |
| workspace JS uses the dashboard session | separate origin; the session cookie is host-only; `Origin` checks; CORS |
| the proxy forwards credentials into the container | `cookie`, `authorization` and `x-api-key` are stripped; only `scantor_editor` is accepted, and it is never forwarded |
| socket symlink swap (Docker socket, other users) | `O_PATH \| O_NOFOLLOW`, `fstat` (socket, uid 1000), connect through `/proc/self/fd` (§8.5) |
| a malicious repo auto-runs code on folder open | workspace trust on, `task.allowAutomaticTasks: off`, no `--disable-workspace-trust` |
| editor key exfiltration | the key is the user's own and never admin; rotated at every start; deleted at stop; lifetime bounded by `SCANTOR_EDITOR_API_KEY_TTL` |
| clickjacking of the editor | `frame-ancestors` = the dashboard origin plus `'self'` (code-server's own nested frames) |
| login CSRF (a victim redeems the attacker's code) | codes are single use and valid for 60 s; the window title shows the owner (`--app-name`); opening the editor from the dashboard always issues a new cookie. Accepted residual risk. |
| tar slip, symlink, hardlink, device entries, zip bombs | helper archive rules (§9.5) inside a sandbox with only the user's subpath and no network |
| git clone-time RCE (CVE-2024-32002 class), SSRF | git runs only in helpers; no submodules, hooks disabled, https only, no redirects, private addresses rejected and pinned; `scantor-egress` has inter-container traffic disabled; the egress deny list applies |
| cross-user file access | volume subpaths per space; `init`/`purge` run as 1000:1000 without capabilities, touch only a validated uuid directory (`<userId>` or `groups/<groupId>`) and never read content; only `prepare` runs as root, and it changes nothing but the owner and mode of the two volume roots |
| access to a group workspace by a non-member or an ex-member | an editor mounts only the groups of the user's memberships at its start (§4); the groups tmpfs is root-owned, so nothing else appears under `/home/coder/groups`; a removal from a group or the group's deletion stops the editor synchronously, the reaper is the backstop (§6.5); open targets resolve by membership only, never with admin power (§8.3); API access follows current membership per request |
| a move that a planted symlink redirects into a third space | `move` mounts the whole workspaces volume but opens every path component through directory descriptors with `O_NOFOLLOW`, renames with `RENAME_NOREPLACE`, validates both space ids, never replaces an existing target and reads no content (§9.4) |
| a group member's code runs in another member's editor | accepted, like collaborators on a shared repository: the code runs only when the other member runs it or trusts its folder, with that member's editor key (non-admin, bounded TTL, §7); see §8.10 |
| privilege escalation in the editor | read-only rootfs, `CapDrop ALL`, `no-new-privileges`, no Docker socket, no fixuid |
| disk exhaustion through the editor | not hard-limited in v1 (Docker volumes have no quotas). Helper operations refuse to grow a workspace beyond `SCANTOR_WORKSPACE_MAX_BYTES`, and `getTaskWorkspace` reports sizes. See future extensions. |

## 11. Decisions made in this document

Decisions 1, 3, 4, 5, 6 and 7 are approved by the lead. The rest are flagged for lead review:

1. **Dedicated editor listener on container port 3001** instead of Host-dispatch inside Nitro on port
   3000. The reason: Nitro 2 / h3 v1 resolves WebSocket upgrades by route path only, its
   `proxyRequest` buffers bodies and drops headers, and a catch-all route would shadow the Nuxt
   renderer. The dedicated listener gives a byte-level relay (the research-verified pattern) and makes
   "nothing but the editor on the editor origin" structural. Host checks remain on both listeners. This
   deviates from decisions.md §5 ("the orchestrator container's port published a second time").
2. **Safe socket connect** through `O_PATH | O_NOFOLLOW` + `/proc/self/fd` (verified), plus a uid check.
3. **Fixed uid:gid 1000:1000** for editors and helpers; isolation by subpath; the official fixuid
   entrypoint is bypassed, so `no-new-privileges` and a read-only rootfs work (verified).
4. **New volume `scantor-editor-home`** (subpath `<userId>`) for settings, shell history and caches;
   created at boot by the orchestrator.
5. **Read-only rootfs and baked, read-only extensions**; no user-installed extensions in v1.
6. **The editor API key is never admin**, is rejected by session-only routes and `createEditorSession`,
   has a TTL of `SCANTOR_EDITOR_API_KEY_TTL`, and the reaper stops the editor at expiry.
7. **Cookie** `v1.<userId>.<startedAtMs>.<expiresAtMs>.<mac>`, 12 h, bound to `editors.startedAt`.
8. **Idle** = no proxied request and no open WebSocket for `SCANTOR_EDITOR_IDLE_TIMEOUT`.
   `--idle-timeout-seconds` is not used; the orchestrator owns the lifecycle.
9. **Helper protocol:** one JSON document on stdout (the tar.gz for `snapshot`), NDJSON on stderr, exit
   codes 0/1/2, and the error code mapping of §9.3. Limits are passed as flags.
10. **New helper operations** `commit`, `discard`, `init`, `purge`, `list --archive` and
    `read --archive`, plus a staging area `.scantor-staging/` with an atomic rename-based replace. Two
    phases (`extract`/`git-*` → `commit`) let the orchestrator decide on conflicts between them.
11. **Imported and uploaded task folders contain no symlinks**; git imports with symlinks are rejected
    with a clear message.
12. **`Set-Cookie` from code-server is stripped** on the editor origin.
13. **`SCANTOR_EDITOR_MAX_RUNNING`** caps concurrent editors (429 `tooManyRequests`).
14. **Git pull** uses a fresh `--filter=tree:0` fetch plus `merge-base --is-ancestor`, instead of a
    `.git` directory in the workspace. Workspaces never contain the imported repository's `.git`.
15. **One editor per user mounts every group workspace of the user**, instead of one editor per group: the editor,
    its key and its cookie stay personal, a user works on personal and group tasks side by side, and the editor
    API key keeps the user's own rights. Group workspaces are mounted at their group's **name**
    (`/home/coder/groups/<groupName>`), which is a slug and immutable, so paths are readable and stable and the CLI
    can map a folder to the qualified name `<group>/<name>` without an API call.
16. **A root-owned tmpfs under the group mounts.** Without it Docker would create the mountpoints inside the user's
    home volume, and the user could replace one with a symlink between two starts; the tmpfs makes the user unable
    to create anything there.
17. **Memberships are read after the `starting` transition and recorded before the container exists**, and the
    transition clears the previous set. A removal therefore either precedes the read (the group is not mounted) or
    finds the group recorded or the start unrecorded, and the membership hook stops the editor synchronously in both
    cases; the reaper's groups rule is the level-triggered backstop. Joining never restarts an editor
    (`restartRequired` instead), because a restart would close the user's open work.
18. **A whole-volume `move` helper** for moving tasks and scripts between spaces: `rename(2)` across two subpath
    mounts fails with `EXDEV`, and a copy would not be atomic. The wider mount is answered with descriptor-based
    no-follow traversal and `RENAME_NOREPLACE`.
19. **Locks and the `init` cache per space, slots per acting user.** Members writing one group workspace are
    serialised; one user's cap covers personal and group work alike.
20. **New folders in a group space never replace an untracked folder** (`commit --expect absent` for a new task or
    script uploaded into a group, unless `force`): there it is most likely another member's work in progress.

## 12. Backbone change requests (written here as if applied)

- [architecture](architecture.md) §4.1 (editor manager), §6.3 and [api](api.md) §9: the editor origin is
  the orchestrator's dedicated listener on container port **3001** (`SCANTOR_EDITOR_PORT → 3001`; the
  Traefik editor router targets 3001). The dashboard listener answers 421 for the editor host. Host
  dispatch therefore happens per listener, not inside Nitro.
- [architecture](architecture.md) §4.2: the workspace helper operations are `prepare | init | purge | list | read |
  write-files | delete-files | scaffold | extract | git-clone | git-pull | commit | discard | snapshot`
  (`list` and `read` with `--archive`).
- [architecture](architecture.md) §4.5 and §7: add the volume `scantor-editor-home` (editors: subpath
  `<userId>` at `/home/coder`; `prepare`/`init`/`purge` helpers: whole). Only `prepare` runs as root, with
  `CHOWN` and `FOWNER`; `init` and `purge` run as 1000:1000 without capabilities. They never read content.
- [architecture](architecture.md) §4.1 boot step 6: ensure the network `scantor-egress` and the volumes
  `scantor-workspaces` and `scantor-editor-home` (compose does not create them).
- [data model](data-model.md) §4.15: add `apiKeyExpiresAt` (Date | null, *internal*); `startedAt` is set
  on entering `starting` and binds editor cookies.
- [api](api.md) §4.18 `createEditorSession`: 429 `tooManyRequests` when `SCANTOR_EDITOR_MAX_RUNNING`
  editors are running; `open` is a task name; `editor.state` may be `starting`.
- [api](api.md) §4.7: `listTaskFiles`/`readTaskFile` with `revision` read the S3 snapshot through
  `list --archive`/`read --archive` helpers (never in-process).
- [api](api.md) §4.18 `createEditorSession`: `openScript` beside `open`; [architecture](architecture.md) §4.2:
  folder operations take `--task` or `--script` ([scripts](scripts.md)).
- Groups: [architecture](architecture.md) §4.2 adds the helper operation `move` and `--user | --group` on `init` and
  `purge`; [data model](data-model.md) §4.15 adds `editors.groups` (`[{id, name}]`, *internal*) and the stop reason
  `groupsChanged`; [api](api.md) §4.18: `getEditor` returns `groups` and `restartRequired`, `createEditorSession`
  takes qualified names and `group` (§8.3) and answers 409 `invalidState` with `details.restartRequired`.

## 13. Future extensions

| Extension | How the design accommodates it |
|---|---|
| User-installed extensions | Add a per-user extensions directory in `scantor-editor-home`, seeded from the baked set at start. The home volume already persists per user. |
| Workspace and home quotas | Per-user volumes or XFS project quotas on the `<userId>` and `groups/<groupId>` directories. Helpers already measure sizes; the reaper could stop editors above a quota. |
| Membership changes without a manual restart | Docker cannot add a mount to a running container. `restartRequired` already tells when the mounts are outdated; the manager could recreate the container at the next idle moment, since code-server restores its state from the home volume. |
| Read-only group members | Each group workspace is its own mount, so a read-only member's editor could mount it with `ReadOnly: true`; the API helpers already decide access per space in one place. |
| Multi-replica orchestrator | Move one-time codes and editor activity to MongoDB. Editor proxies must run on the host that mounts `scantor-editor-sockets`; route the editor origin to that replica. |
| Other editor types (JupyterLab, plain terminal) | The proxy speaks HTTP and WebSocket over a unix socket and is application-agnostic; an `editors.kind` field would select image and flags. |
| Collaborative or admin read-only view | A separate read-only container mounting the subpath `:ro`, with its own cookie scope. The editor itself stays owner-only. |
| Browser-side debugging | Debug adapters run inside the editor; a future `testRun` debug mode could expose a debug port to the editor over `scantor-sandbox`. |
| In-tree relative symlinks in uploads | The archive rules could accept symlinks whose lexical target stays inside the task folder; packs already store symlinks. |
| git over SSH, submodules | Separate opt-in helper flags. The git environment is built in one place (§9.7). |
| Git import of scripts | `extract --kind` exists; `git-clone` would look for `scantor-script.yaml` candidates the same way and commit them with `--script`. |
| Helper execution on separate builder nodes | Helpers are stateless commands with stdin/stdout I/O; any host that mounts the volume could run them. |
