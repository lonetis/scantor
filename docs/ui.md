# UI

This document specifies the web UI of the orchestrator: a Nuxt 4 single-page application built with
Nuxt UI 4 (UDashboard* layout components, UTable, UForm + zod) that follows agentor's dense, dark-first
developer-tool look. It defines the `app/` structure, the navigation, every page with its content, data
sources (by `operationId` from [api](api.md)) and actions, the JSON-Schema form renderer used for task,
scan and analysis configs, how spaces and groups appear (group filters, group selects, badges, moves and the
admin group pages), the polling/SSE strategy, the central fetch wrapper and error toasts, theme,
accessibility rules that the Playwright suite depends on, icons, security headers and local UI state.
Server routes, resource shapes and states are defined in [api](api.md) and [data model](data-model.md);
this document never redefines them.

## 1. Stack and configuration

| Item | Choice |
|---|---|
| Framework | Nuxt 4.6 (`ssr: false`, SPA), Nitro `node-server` preset (shared with the API, [architecture](architecture.md) §4.1) |
| Components | Nuxt UI 4.12 (`@nuxt/ui`), Tailwind CSS 4.3 (CSS-first: `@import "tailwindcss"; @import "@nuxt/ui";`) |
| Layout | `UDashboardGroup`, `UDashboardSidebar`, `UDashboardPanel`, `UDashboardNavbar`, `UDashboardToolbar`, `UDashboardSidebarCollapse`, `UDashboardSidebarToggle` |
| Tables | `UTable` (TanStack) with server-side cursor loading (`Load more`), `sticky`, `virtualize` for result tables |
| Forms | `UForm` + `UFormField`; static forms validate with zod schemas from `#shared/schemas`; JSON-Schema forms validate with `@cfworker/json-schema` through `UForm`'s `validate` prop (§6) |
| Auth client | `better-auth/vue` `createAuthClient` with `passkeyClient()` and `oauthProviderClient()` |
| Helpers | `@vueuse/core` (explicit dependency): `useIntervalFn`, `useDocumentVisibility`, `useInfiniteScroll`, `useDebounceFn` |
| JSON Schema | `@cfworker/json-schema` (draft 2020-12): an interpreter that generates no code, so the production CSP needs no `'unsafe-eval'` (§13). The server validates with ajv ([tasks](tasks.md) §6.3) and stays authoritative. |
| Canvas | `@vue-flow/core` with `@vue-flow/background` and `@vue-flow/minimap` for the node canvas (§5.15): only `@vue-flow/core/dist/style.css`, imported by `NodeCanvas.vue` (no default theme; colors come from the Nuxt UI tokens through inline styles of the edges and the rules of `main.css`), and controls of our own instead of `@vue-flow/controls`, whose buttons have no names |
| Icons | `@iconify-json/lucide` only, bundled (§12) |
| Type checking | `nuxt typecheck` with `vue-tsc` and TypeScript `~6.0.3` (not 7, [development](development.md) §11) |

`nuxt.config.ts` essentials (UI-relevant only; Nitro/OpenAPI settings are in [api](api.md)):

```ts
export default defineNuxtConfig({
  modules: ['@nuxt/ui', '@nuxt/eslint'],     // @nuxt/eslint: standalone lint config (development §15)
  ssr: false,
  css: ['~/assets/css/main.css'],
  ui: { fonts: false },                       // system font stacks; no font downloads at build or run time
  colorMode: { preference: 'dark', fallback: 'dark', storageKey: 'scantor-color-mode' },
  icon: {
    clientBundle: { scan: { globInclude: ['app/**/*.{vue,ts}'] } },
    serverBundle: 'local',
    fallbackToApi: false,
    localApiEndpoint: '/_icons',              // outside /api, see §12
  },
  experimental: { emitRouteChunkError: 'automatic-immediate' },  // re-verify on Nuxt 4.6 before keeping
  compatibilityDate: '2026-10-01',
})
```

`app/app.config.ts` (inside `app/`, otherwise Nuxt ignores it):

```ts
export default defineAppConfig({ ui: { colors: { primary: 'green', neutral: 'slate' } } })
```

The SPA reads no runtime configuration. Everything instance-specific (public, tunnel, editor and MCP URLs,
feature flags, limits, version, CLI image) comes from `getInstanceInfo` (`GET /api/info`) and
`getSetupStatus` (`GET /api/setup/status`). Both describe the origin the page was loaded from: `origin` is
`tunnel` for a page loaded through the tunnel URL ([deployment](deployment.md) §10.2), and then `mcpUrl`,
`features` and `limits` are those of the tunnel origin. The UI never compares `window.location.origin` with a
configured URL to find out. `useInstance` loads the info once per page; after a failed load the next caller tries
again, and the route middleware asks on every authenticated navigation, so a failure lasts until the next page change
at most. While the info is missing `features.downloads` stays true, because downloads work on the public URL: a
download handler (FileChip, test-run files, exports, bundles) first awaits the info (`downloadsAvailable()`) and
follows no presigned link when the origin turns out to lack downloads, and image previews wait for the info
(FileChip loads it itself while it is missing). Only the plain download links (revision and script-run sources,
script-run outputs) stay enabled during the first moment of a page whose info has not arrived yet. The download links
dialog of a parquet export (§5.13.6) is no download: it stays enabled through the tunnel, because its export links
always name the public URL, and only its "Download export manifest" follows a presigned link and is gated.

The brand comes from `brand/` at the repository root ([brand/README.md](../brand/README.md)) and is used in
place, never copied. Nitro serves `brand/favicons/` at the root (`nitro.publicAssets`: `/favicon.ico`,
`/favicon.svg`, `/apple-touch-icon.png`, `/site.webmanifest` and the icons the manifest names, no session
needed), `app.head` links them in the shell HTML with `theme-color` `#111923`, and the Scalar page of §13
links the same two favicons. Components import SVGs through the alias `#brand`; the build inlines them as
`data:` URLs, which `img-src` admits (§13), and `vite.server.fs.allow` admits `brand/` for `nuxt dev`.
`AppLogo` renders the wordmark (`logos/scantor-logo-light.svg` or `-dark.svg` by the resolved color mode,
`alt="scantor"`) or, with `variant="mark"`, the decorative standalone S (`marks/scantor-mark-gradient.svg`,
`alt=""`), never both side by side: the wordmark already begins with the S.

## 2. `app/` structure

```
orchestrator/app/
├── app.vue                       <UApp :toaster="{ position: 'bottom-right' }"><NuxtLayout><NuxtPage/></NuxtLayout></UApp>
├── app.config.ts                 colors (primary green, neutral slate)
├── assets/css/main.css           tailwind + nuxt ui imports, font stacks, log/JSON viewer tokens
├── layouts/
│   ├── default.vue               UDashboardGroup + AppSidebar + <slot/>
│   └── auth.vue                  centered card (login, setup, OAuth consent)
├── middleware/
│   └── auth.global.ts            setup / session / admin / tunnel guard driven by page meta
├── plugins/
│   ├── api.ts                    provides $api (central $fetch wrapper, §8)
│   └── zod.ts                    zod jitless before any schema exists (no eval probe under the CSP, §13)
├── pages/                        §4 route map
├── components/                   flat, PascalCase, role suffixes (§2.1)
├── composables/                  use<Resource> data composables, use<Thing> UI composables (§7)
└── utils/                        auto-imported pure helpers: status.ts, format.ts, errors.ts,
                                  json-pointer.ts, ansi.ts, navigation.ts, schema-subset.ts, download.ts,
                                  clipboard.ts, consent.ts (OAuth consent access levels), dialog.ts (modal
                                  focus), ui-prefs.ts (§14 store shape), bundles.ts (§5.9 bundle helpers),
                                  tunnel.ts (the copy of the tunnel notices, §3.2), groups.ts (group filter
                                  values and their list query, space queries, qualified labels, editor links,
                                  the new-scan group default, the move texts, §5.25), opt-outs.ts (kind
                                  labels, coverage and preview texts, the confirmation warnings, error labels,
                                  §5.27), node-allocations.ts (the rows of the node allocation editor, their
                                  problems and request entries, the settings card text, the scan choices of
                                  "Allocate scan", §5.13, §5.15), nodes.ts (a node's capacity and warnings, the
                                  menu "Node actions for <name>", the labels of the pending reasons),
                                  node-canvas.ts (the node canvas: auto layout, free slots for new cards, edge
                                  styles, stored positions, worker chips by scan, metric tiles, sparkline
                                  shapes, master texts, §5.15),
                                  node-metrics.ts (the usage columns of the nodes table, the windows, time grid
                                  and charts of the node page's node metrics, §5.15)
```

Types and validation schemas are shared with the server, never duplicated in `app/`:

| Location | Content | Import |
|---|---|---|
| `orchestrator/shared/types/<area>.ts` | API representations (`Task`, `Revision`, `Scan`, `ScanSummary`, `Analysis`, `Worker`, `Node`, `ApiError`, …) exactly as in [api](api.md) §2 | auto-imported (Nuxt 4 `shared/types`) |
| `orchestrator/shared/schemas/<area>.ts` | zod request schemas (`startScanBody`, `createTaskBody`, `scaleScanBody`, `createUserBody`, …); the server validates with them and `UForm` uses them | `#shared/schemas/<area>` |
| `orchestrator/shared/utils/<x>.ts` | pure helpers shared with the server: enum value lists, `scanActions(scan)` (which lifecycle actions a state allows, from [architecture](architecture.md) §11.3), slug rules | auto-imported (Nuxt 4 `shared/utils`) |

Naming conventions (from agentor): components live flat in `components/` and carry a role suffix:
`XxxModal` (dialog), `XxxSlideover` (side panel), `XxxPanel` (tab content), `XxxTable`, `XxxCard`,
`XxxSection` (account page section), `XxxField` (schema form field), `XxxStep` (wizard step). Routable
screens exist only in `pages/`.
Pages call their composables directly; there is no event relaying through layout components.

### 2.1 Components

| Area | Components |
|---|---|
| Shell | `AppSidebar`, `AppLogo`, `ThemeToggle`, `UserMenu`, `RefreshButton`, `SidebarCollapseButton` |
| Common | `StatusBadge` (kind + state → color/icon/label from `utils/status.ts`), `IdChip` (short id + copy), `GroupBadge` (the space of a resource: the group's name linking to that kind's list filtered to the group, or an outlined "personal"; for admins "personal · <owner>" on another user's resource), `GroupSelect` (the space a created or moved resource lands in, §5.25), `GroupFilter` (the space filter of a list, §5.25), `MoveModal` (§5.25), `CopyButton`, `RelativeTime`, `DurationText`, `BytesText`, `JsonView` (text-only, collapsible, long-string truncation), `InlineCodeText` (template and schema descriptions with Markdown code spans as `<code>`, everything else plain text), `CodeBlock`, `LogView` (ANSI-stripped, follow toggle), `EmptyState`, `ConfirmModal`, `SecretRevealModal` (token/key shown once), `KeyValueEditor`, `FileDropZone`, `LoadMoreButton`, `NumberInput` (`UInputNumber` whose increment and decrement buttons have tooltips; used instead of it everywhere), `CloseButton` (the `#close` slot of every `UModal` and `USlideover`, with its tooltip) |
| Schema forms | `SchemaForm`, `SchemaField` (dispatcher), `StringField`, `NumberField`, `BooleanField`, `EnumField`, `ArrayField`, `ObjectField`, `MapField`, `UnionField` (discriminated unions), `UploadField`, `JsonField`, `SchemaTable` (read-only schema viewer) |
| Tasks | `TaskTable`, `TaskHeader`, `TaskWorkspaceCard`, `TaskFilesBrowser`, `RevisionTable`, `RevisionFacts`, `BuildLog`, `BuildErrors`, `DescribeView`, `PublishModal`, `BundleModal`, `TestRunPanel`, `TestRunAnalysisSlideover`, `WizardSourceStep`, `WizardLanguageStep`, `WizardTemplateStep`, `WizardNameStep`, `WizardGitStep`, `WizardUploadStep`, `GitCredentialModal` (§5.7) |
| Scans | `ScanTable`, `ScanHeader`, `ScanControls`, `ScanProgress`, `ScanStats`, `ScanHealth`, `ConditionItem`, `ScanSettingsCard`, `ScanResultsTable`, `ResultsFilterBar`, `AnalysisSlideover`, `AttemptsTable`, `FileChip`, `QueryConsole`, `ExportsPanel`, `ExportModal`, `ExportLinksModal` (§5.13.6), `ScaleModal`, `ScanNodeAllocationsModal` and `NodeAllocationsFields` (admins, §5.13), `RestartModal`, `WorkersTable`, `InflightTable`, `WorkerLogsModal`, `EventTimeline`, `NewScanForm`, `RevisionPicker`, `SettingsFields`, `EstimateBadge` |
| Scripts | `ScriptTable`, `ScriptRunsTable`, `ScriptRunForm`, `ScriptScanPicker`, `ScriptSecretsField`, `ScriptRunRestartModal`, `RunScriptModal`, `FilesBrowser` (shared with `TaskFilesBrowser`) |
| Admin | `NodeCanvas` (vue-flow), `NodeCanvasMasterCard`, `NodeCanvasNodeCard`, `NodeScanAllocationEditor`, `NodeAllocateScanModal`, `MetricSparkline` (hand-written SVG), `NodeMetricsCard` (§5.15), `NodeTable`, `NodeFormModal`, `NodeJoinModal`, `NodeResolverCard`, `NodeDaemonConfigTable`, `NodeDaemonOverridesModal`, `UserTable`, `UserFormModal`, `BanUserModal`, `GroupTable`, `GroupFormModal`, `GroupMembersTable`, `UserPicker`, `ToolCard`, `JobsTable`, `DisclaimerPreview` (§5.26), `OptOutRequestTable`, `OptOutRequestModal`, `OptOutApproveModal`, `OptOutRejectModal`, `OptOutTable`, `OptOutFormModal`, `OptOutImportModal`, `OptOutEnforcement` (§5.27) |
| Account | `ProfileSection`, `PasswordSection`, `PasskeysSection`, `SessionsSection`, `EditorSection`, `ApiKeysSection`, `McpAccessSection`, `OAuthAppsSection`, `CredentialsTable`, `CredentialFormModal` |
| Catalog | `TemplateCard` |

## 3. Layout and navigation

### 3.1 Shell

```
┌──────────────────────── UDashboardGroup (storage="local", storage-key="scantor-dashboard") ──────────────────────┐
│ UDashboardSidebar (collapsible, resizable)   │ UDashboardPanel (one per page)                                     │
│ ┌──────────────────────────────────────────┐ │ ┌ #header: UDashboardNavbar ─────────────────────────────────────┐ │
│ │ wordmark · ThemeToggle                   │ │ │ [≡ collapse] Title · badges            [Refresh] [actions…]    │ │
│ │ [ New scan ]   [ New task ]              │ │ ├ UDashboardToolbar: page tabs (UTabs / UNavigationMenu)         │ │
│ │ ── Workspace ──                          │ │ └────────────────────────────────────────────────────────────────┘ │
│ │ Overview · Tasks · Scripts · Scans (n) · │ │ #body: page content (scrolls)                                     │
│ │ Templates · Editor                       │ │                                                                   │
│ │ ── Access ──                             │ │                                                                   │
│ │ CLI & MCP access · Git credentials       │ │                                                                   │
│ │ ── Admin ── (admins only)                │ │                                                                   │
│ │ Nodes (offline n) · Users · Groups ·     │ │                                                                   │
│ │ Disclaimer · Opt-outs (pending n) ·      │ │                                                                   │
│ │ Admin tools                              │ │                                                                   │
│ │ ── (bottom) API docs ↗                   │ │                                                                   │
│ │ #footer: UserMenu (avatar, name, admin   │ │                                                                   │
│ │   badge, email) → Account · Sign out     │ │                                                                   │
│ └──────────────────────────────────────────┘ │                                                                   │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- `layouts/default.vue` renders `UDashboardGroup` → `AppSidebar` + `<slot/>`. Every page renders one
  `UDashboardPanel` with `id` = route name; the `#header` slot holds `UDashboardNavbar` (title,
  `#leading` = `SidebarCollapseButton`, which is `UDashboardSidebarCollapse` with its name as tooltip,
  `#right` = page actions) and optionally a `UDashboardToolbar`
  with page tabs.
- On screens below `lg`, the sidebar becomes a drawer opened by `UDashboardSidebarToggle` (aria-label
  "Open navigation").
- Page titles: `useHead({ title: '<Page> · scantor' })`.

### 3.2 Sidebar items

Defined once in `app/utils/navigation.ts` (a `.ts` file, hence the icon scan glob in §1).

| Group | Label | Route | Icon | Badge | Visible |
|---|---|---|---|---|---|
| (top buttons) | New scan (primary, block) | `/scans/new` | `i-lucide-play` | – | all |
| | New task (neutral outline, block) | `/tasks/new` | `i-lucide-plus` | – | all |
| Workspace | Overview | `/` | `i-lucide-layout-dashboard` | – | all |
| | Tasks | `/tasks` | `i-lucide-package` | – | all |
| | Scripts | `/scripts` | `i-lucide-file-code-2` | – | all |
| | Scans | `/scans` | `i-lucide-radar` | count of the scans of the caller's spaces (personal space and groups, `listScans?mine=true`, also for admins) in `creating`/`running`/`paused` | all |
| | Templates | `/templates` | `i-lucide-layout-template` | – | all |
| | Editor | `/editor` | `i-lucide-code` | – | `features.editor` (false through the tunnel) |
| Access | CLI & MCP access | `/account/access` | `i-lucide-terminal` | – | all |
| | Git credentials | `/account/credentials` | `i-lucide-key-round` | – | all |
| Admin | Nodes | `/admin/nodes` | `i-lucide-server` | offline nodes (color error) | admins |
| | Users | `/admin/users` | `i-lucide-users` | – | admins |
| | Groups | `/admin/groups` | `i-lucide-group` | – | admins |
| | Disclaimer | `/admin/disclaimer` | `i-lucide-scroll-text` | – | admins |
| | Opt-outs | `/admin/opt-outs` | `i-lucide-shield-ban` | pending opt-out requests (color warning) | admins |
| | Admin tools | `/admin/tools` | `i-lucide-wrench` | – | admins (through the tunnel without the tool cards, §5.20) |
| (bottom) | API docs ↗ | `/api/docs` (new tab) | `i-lucide-book-open` | – | all |

The Scans, Nodes and Opt-outs badges come from the singleton `useSidebarCounts()` (one poll, §9; for admins also
the `pendingRequests` count of `getOptOutBlocklist`, never the requests themselves with the submitters' data, shown
exactly up to 200 and as "200+" above). The
Disclaimer and Opt-outs links are always visible to admins, whether or not `SCANTOR_DISCLAIMER_URL` is set: the
opt-out list works without a page. The header holds the wordmark (`AppLogo`, at full size down to the minimum
sidebar width) and the `ThemeToggle`; collapsed, it holds only the standalone S in the link named "scantor
overview" (§1). The footer `UserMenu` is a `UDropdownMenu` with "Account" (`/account`), "CLI & MCP access" and
"Sign out". Sign-out calls `signOut()` and then hard-reloads to `/login` (resets every module-level singleton).

Through the tunnel (`origin === 'tunnel'`) a "Tunnel URL" badge (`i-lucide-cloud`, warning, subtle; the icon
alone while collapsed; `data-testid="tunnel-badge"`) sits above "API docs" on every page. Its tooltip, also its
accessible name, reads "Loaded through the tunnel URL. The editor, file downloads and the admin tools are available
at <publicUrl>." The copy of every tunnel notice lives in `app/utils/tunnel.ts`.

## 4. Route map

`meta` columns: **auth** `false` = public page; **admin** `true` = admins only (the server enforces it
again); **tunnel** `false` = not offered through the tunnel (the server refuses its operations there). Layout
`auth` for the three public pages, `default` everywhere else.

| Route | Page file | Meta | Main operations |
|---|---|---|---|
| `/login` | `pages/login.vue` | auth false | `getSetupStatus`, better-auth sign-in |
| `/setup` | `pages/setup.vue` | auth false | `getSetupStatus`, `createSetupAdmin`, `createSetupPasskeyToken` |
| `/oauth/consent` | `pages/oauth/consent.vue` | auth false (requires a session; redirects to login keeping the query) | better-auth `oauth2/public-client`, `oauth2/consent` |
| `/` | `pages/index.vue` | | `listScans`, `listTasks`, `getHealth`, `listNodes` (admin) |
| `/tasks` | `pages/tasks/index.vue` | | `listTasks`, `listGroups` |
| `/tasks/new` | `pages/tasks/new.vue` | | `listLanguages`, `listScaffolds`, `listTemplates`, `listGroups`, `createTask`, `importGitTask`, `uploadTask`, `listCredentials` |
| `/tasks/:taskId` | `pages/tasks/[taskId]/index.vue` | | `getTask`, `getTaskWorkspace`, `listRevisions`, `listTaskFiles`, `readTaskFile`, `testTask`, `streamTestRun`, `listTestRuns`, `getTestRun`, `cancelTestRun`, `publishRevision`, `pullGitTask`, `listCredentials` (credential chooser), `moveTask`, `deleteTask`, `listScans`, `listUploads`, `createUpload` |
| `/tasks/:taskId/revisions/:revision` | `pages/tasks/[taskId]/revisions/[revision].vue` | | `getRevision`, `getRevisionBuildLog`, `downloadRevisionSource`, `getRevisionBundle`, `createRevisionBundle` |
| `/scripts` | `pages/scripts/index.vue` | | `listScripts`, `listGroups` |
| `/scripts/new` | `pages/scripts/new.vue` | | `listGroups`, `createScript` |
| `/scripts/:scriptId` | `pages/scripts/[scriptId]/index.vue` | | `getScript`, `listScriptFiles`, `readScriptFile`, `listScriptRuns`, `startScriptRun`, `listScans`, `getScan`, `moveScript`, `deleteScript`, `downloadScriptWorkspace` (link) |
| `/scripts/:scriptId/runs/:runId` | `pages/scripts/[scriptId]/runs/[runId].vue` | | `getScriptRun`, `getScriptRunLogs`, `cancelScriptRun`, `restartScriptRun`, `getScriptRunOutputDownload` and `getScriptRunSourceDownload` (links with `redirect=true`), `getScript` |
| `/editor` | `pages/editor.vue` | tunnel false | `getEditor`, `createEditorSession`, `stopEditor` |
| `/scans` | `pages/scans/index.vue` | | `listScans`, `listTasks`, `getTask`, `listGroups`, lifecycle operations, `moveScan` |
| `/scans/new` | `pages/scans/new.vue` | | `listTasks`, `listRevisions`, `getRevision`, `listGroups`, `getGroup` and `getAccount` (the privileged permission of the scan's space), `listUploads`, `createUpload`, `estimateTemplate`, `startScan`, `listNodes` (admins: the node allocations) |
| `/scans/:scanId` | `pages/scans/[scanId].vue` | | `getScan`, lifecycle operations, `moveScan`, `listNodes` and `updateScanNodeAllocations` (admins), `listScripts` ("Run script"), `listAnalyses`, `getAnalysis`, `queryAnalyses`, `aggregateAnalyses`, `listScanWorkers`, `listInflightAnalyses`, `getWorkerLogs`, `listScanEvents`, `exportScan`, `listExports`, `getExport`, `deleteExport`, `getExportLinks`, `revokeExportLinks`, `getFileDownload`, `getJob`, `getScanRevision` |
| `/templates` | `pages/templates.vue` | | `listTemplates`, `estimateTemplate` |
| `/account` | `pages/account/index.vue` | | `getAccount`, `updateAccount`, `setAccountPassword`, `removeAccountPassword`, better-auth password/email/passkey/session endpoints, `listGroups`, `getEditor`, `stopEditor` |
| `/account/access` | `pages/account/access.vue` | | `listApiKeys`, `createApiKey`, `deleteApiKey`, `listOAuthApps`, `revokeOAuthApp`, `getInstanceInfo` |
| `/account/credentials` | `pages/account/credentials.vue` | | `listGroups`, `listCredentials`, `createCredential`, `updateCredential`, `moveCredential`, `deleteCredential` |
| `/admin/nodes` | `pages/admin/nodes/index.vue` | admin | `getNodeOverview` (node canvas), `listNodes` (table), `createNode`, `updateNode`, `deleteNode`, `rotateNodeToken`, `revokeNodeToken`, `getNodeJoin`, and on the canvas's cards `updateNodeDaemonOverrides`, `updateScanNodeAllocations`, `listScans` and `getScan` ("Allocate scan") |
| `/admin/nodes/:nodeId` | `pages/admin/nodes/[nodeId].vue` | admin | `getNode`, `getNodeMetrics`, `listNodeWorkers`, `listNodeEvents`, `updateNodeDaemonOverrides`, `deleteNodeDaemonOverrides` |
| `/admin/users` | `pages/admin/users.vue` | admin | `listUsers`, `createUser`, `updateUser`, `setUserPassword`, `banUser`, `unbanUser`, `deleteUser`, `getJob` |
| `/admin/groups` | `pages/admin/groups/index.vue` | admin | `listGroups`, `createGroup`, `deleteGroup` |
| `/admin/groups/:groupId` | `pages/admin/groups/[groupId].vue` | admin | `getGroup`, `updateGroup`, `listUsers` (member search), `addGroupMember`, `removeGroupMember`, `deleteGroup` |
| `/admin/disclaimer` | `pages/admin/disclaimer.vue` | admin | `getDisclaimer`, `updateDisclaimer`, `previewDisclaimer` |
| `/admin/opt-outs` | `pages/admin/opt-outs.vue` | admin | `listOptOutRequests`, `getOptOutRequest`, `approveOptOutRequest`, `rejectOptOutRequest`, `deleteOptOutRequest`, `deleteOptOutRequests`, `listOptOuts`, `createOptOut`, `updateOptOut`, `deleteOptOut`, `exportOptOuts` (links), `importOptOuts`, `getOptOutBlocklist`, `refreshOptOuts`, `checkOptOut`, `getJob` |
| `/admin/tools` | `pages/admin/tools.vue` | admin | `getInstanceInfo` (`adminTools`), `createToolsSession` (navigation), `listJobs`, `getHealth` |

Route parameters always use ids (`taskId`, `scanId`, `scriptId`, `runId`, `groupId` uuids, `revision` number),
because a bare task *name* resolves only in the caller's personal space, the same name repeats across spaces, and
admins open other users' tasks. A typed personal task name in the address bar still works (the API accepts it).
The UI never puts a qualified name `<group>/<name>` into an API path (its `/` would travel as `%2F`, which proxies
may refuse): `useTaskChoices` resolves one with `listTasks?group=<group>&q=<name>` and an exact name match (§7).
Query parameters carry tab, drawer and filter state: `?tab=<tab>` on task and scan detail, `?analysis=<seq>` opens
the analysis drawer, `?revision=<ref>` preselects the revision on `/scans/new` (`<task>@<N>`, with `<task>` an id,
a personal name or `<group>/<name>`), `?task=<name>` or `?script=<name>` on `/editor`, plus `&group=<group name>`
for a group's folder, `?created=1` and `?scan=<id>[,…]` on script detail, `?redirect=<path>` on `/login`,
`?tab=edit|preview` on `/admin/disclaimer`, `?tab=requests|list|enforcement` on `/admin/opt-outs` with
`&request=<optOutRequestId>` opening one request, `?view=canvas|table` on `/admin/nodes` (the node canvas without
it). `?group=` is the group filter of `/tasks`, `/scripts` and
`/scans` (`all`, `personal`, `mine`, a group id or a group name, §5.25), the space shown on `/account/credentials`
(`personal` or a group id) and the preselected space of `/tasks/new`, `/scripts/new` and `/scans/new` (a group
id).

### 4.1 Route middleware (`auth.global.ts`)

```
to.meta.auth === false ──► allow (login, setup, consent)
setup not yet confirmed done ──► GET /api/setup/status ──► needsSetup ? /setup : cache "done" (never flips back)
await better-auth session (wait while isPending)
no session ──► /login?redirect=<to.fullPath>   (consent: /login?<original OAuth query>)
to.meta.admin && role !== 'admin' ──► / + toast "Admins only"
to.meta.tunnel === false && getInstanceInfo.origin === 'tunnel' ──► / + toast "Not available through the tunnel URL"
                                                                     ("Open <publicUrl><path> instead.")
```

`redirect` is accepted only when it is a same-origin path (starts with `/`, not `//`, no scheme). The tunnel
guard keeps deep links such as `/editor?task=<name>` from calling operations that answer 404 through the tunnel,
which the page would read as a missing task. Only `/editor` carries `tunnel: false`; `/admin/tools` stays
available through the tunnel and replaces only its tool cards with an alert (§5.20).

## 5. Pages

Shared page conventions: every polled page has a `Refresh` icon button (aria-label "Refresh") in the
navbar that refetches immediately; lists use `Load more` (cursor or `afterSeq`) instead of page numbers,
because every list API is cursor-based ([api](api.md) §1.8); empty states use `EmptyState` (big faded
icon + one line + optional primary action); destructive operations go through `ConfirmModal` (page-level)
or a two-step inline button (row-level, agentor pattern); the UI never calls `window.confirm()` or
`window.prompt()`.

### 5.1 Login (`/login`)

- Centered card (layout `auth`): wordmark, form `UForm` with zod `{email, password}`:
  `UInput type="email" autocomplete="username webauthn"`, `UInput type="password"
  autocomplete="current-password webauthn"`, submit "Sign in" (`type="submit"`, block).
- When `getSetupStatus.passkeysEnabled`: an "or" divider and "Sign in with passkey" (outline,
  `i-lucide-key-round`). On mount, if `PublicKeyCredential.isConditionalMediationAvailable()` resolves true
  and `navigator.webdriver` is false, start `client.signIn.passkey({ autoFill: true })` (conditional UI);
  it is skipped under webdriver because it races test-driven passkey calls.
- On mount: `needsSetup` → `/setup`; an existing session (checked with `GET /api/auth/get-session`) →
  hard navigation to the redirect target.
- Success: if the URL carries a signed OAuth query (`sig` parameter) follow the better-auth redirect;
  otherwise `window.location.href = redirect || '/'` (hard reload).
- Errors inline under the form (`invalid credentials`; 429 from better-auth's rate limit, 10 sign-ins per
  minute per client IP ([auth](auth.md) §2.7) → "Too many attempts, try again in a minute"; `banned`).

### 5.2 Setup (`/setup`)

- Reads `token` from the query, keeps it in `sessionStorage` (key `scantor-setup-token`, so a reload still
  works; removed after success or on `409 setupCompleted`) and immediately removes it from the address bar
  with `history.replaceState` (the token must not stay in history, [auth](auth.md) §7.2).
- `getSetupStatus.needsSetup === false` → `/login`.
- Without a token: explanation "Open the setup link printed in the orchestrator log" with the command
  `docker logs scantor-orchestrator 2>&1 | grep /setup` (CodeBlock; the container name is the same in the
  dev and the prod stack, so the command needs no compose file) and an input to paste the token.
- Segmented control "Password | Passkey" (passkey only when `passkeysEnabled`):
  - Password: `{name, email, password, confirm}` (zod: password 8–128, confirm equal) →
    `createSetupAdmin` with header `X-Scantor-Setup-Token` → better-auth `signIn.email` → hard reload `/`.
  - Passkey: `{name, email}` → `createSetupPasskeyToken` → `client.passkey.addPasskey({ name: 'Primary
    passkey', context: token })` (the registration creates the admin and signs the browser in,
    [auth](auth.md) §7.3) → hard reload `/`.
- `401 setupTokenInvalid` → inline "The setup token is missing or wrong. Restarting the orchestrator
  prints a new one." `409 setupCompleted` → `/login`.

### 5.3 OAuth consent (`/oauth/consent`)

Layout and behaviour follow [mcp](mcp.md) §3.3:

- Loads the client with better-auth `oauth2/public-client` (`client_id` from the query). Shows the client
  name (DCR clients carry an "unverified" badge; CIMD clients show the metadata document's host), a link
  to `client_uri` only when it is `http(s)`, the **redirect origin** prominently ("After approval you will
  return to `http://127.0.0.1:53682`", protects against look-alike names) and the signed-in user's email.
- **Access level** (`URadioGroup`): "Read only" (`scantor:read`: read tasks, scans and results), "Read and
  write" (`scantor:read scantor:write`: also create and change tasks and start and control scans;
  preselected), "Admin" (`scantor:read scantor:write scantor:admin`: also manage nodes; rendered only for
  admins and never preselected). An option is enabled only when the client requested all of its scopes.
- "Approve" calls `oauth2/consent` with `{accept: true, scope: "<requested non-scantor scopes> <level
  scopes>"}`, "Deny" with `{accept: false}`; both follow the returned redirect ([auth](auth.md) §2.8).
- Served with `frame-ancestors 'none'` (§13).

### 5.4 Overview (`/`)

| Block | Content | Source |
|---|---|---|
| Active scans | cards for scans in `creating`, `running`, `paused`: name, `task@N` (qualified for a group task, `team-a/echo@3`) with the group badge of a group scan, state badge, `ScanProgress` (compact), rate, ETA, conditions icon | `listScans?state=creating,running,paused&limit=20` |
| Needs attention | scans with `conditionsCount > 0` or `state=failed` in the last list page, with the top condition | same list + `listScans?state=failed&limit=10` |
| Recent scans | last 10 scans (`ScanTable` compact) | `listScans?limit=10` |
| Recent tasks | last 5 tasks: name, group badge of a group task, language, latest revision badge, "Unpublished changes" badge | `listTasks?limit=5` |
| Platform health (admins) | component dots for mongo, rabbitmq, s3, registry; RabbitMQ alarms; nodes online/offline/total, free capacity (the sum of `max(0, capacity − activeWorkers)` over online, uncordoned nodes, with capacity = `info.maxWorkers`, capped by the node's admin worker limit `maxWorkers` when set) | `getHealth`, `listNodes` |
| Quick actions | New task, New scan, CLI & MCP access | – |

Empty first-run state: "No tasks yet" with "Create your first task" (→ `/tasks/new`). The lists cover every space
the caller can access (admins: everything), like the API defaults.

### 5.5 Tasks list (`/tasks`)

- Toolbar: search (`q`, debounced 300 ms), language filter (`USelect` from `listLanguages`), `GroupFilter`
  (§5.25; `?group=`, which the address bar follows).
- `TaskTable` columns: name (link, mono), group (`GroupBadge`, linking to `/tasks?group=<id>`; also in the
  compact table), language (`UBadge`), source (`scaffold`/`upload`/`git` with icon), latest revision (`@N` +
  state badge), "Unpublished changes" badge when `workspace.dirty`, privileged badge, revisions
  (`revisionCount`), "Created by" (for admins, and whenever a row is a group task: "you", a member's name or, for
  admins, the email, `useUserLabels`), updated (relative).
- Navbar action "New task". Row click → `/tasks/:taskId`.

### 5.6 New task wizard (`/tasks/new`)

A **Group** field (`GroupSelect`, §5.25) above the stepper chooses the space every source creates the task in:
"Personal" by default, `?group=<id>` preselects, hidden for a user without groups. `UStepper` whose steps depend on
the chosen source. Step 1 is always **Source**: three cards "From a scaffold", "Import from git", "Upload a
folder".

**From a scaffold** (source → language → template → name):

| Step | Content | Source |
|---|---|---|
| Language | one card per language: title, base image, default entry, extensions | `listLanguages` |
| Template | cards for every template the language's scaffold supports: title, description, example analysis config (JsonView, compact), "pins inputs" badge when `resolves`; plus a "Custom schedule" card (template `custom`: generator stub) | `listTemplates` ∩ `listScaffolds[language].templates` |
| Name | `name` (slug rules from `#shared/schemas/tasks`: `^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$`, not a reserved name, live validation), `description` (≤ 500) | – |

"Create task" → `createTask {name, language, template, description, group}` → `/tasks/:id` with a success
banner offering "Open in editor", "Start test run" and "Publish". `409 alreadyExists` → inline under name, naming
the space ("A task with this name already exists in team-a." or "… in your personal space.").

**Import from git**: `url` (https only, no userinfo, no leading `-`: zod with the request schema's `gitUrl`, so such URLs are rejected before any request), `ref` (default `HEAD`), `path` (default `.`), credential
(`USelect` + "None" from `listCredentials?group=<id>`: only credentials of the target space, because a git task
pulls only with a credential of its own space; link "Add a credential" → `/account/credentials?group=<id>` in a new
tab) → `importGitTask` with `group`. Changing the group resets the credential and the candidates. A 200 with
`imported: []` and `candidates` adds a step "Select tasks": checkbox list (name, language, path, "already exists"
or, in a group, "already exists in the group" badge disables the row) → `importGitTask` with `select`. One
imported task → its page; several → `/tasks` with a toast. `422 gitFailed` shows `details.message` inline.

**Upload a folder**: `FileDropZone` accepting `.tar.gz`/`.tgz` (the CLI `scantor push` is the main path;
the help text shows `tar czf task.tgz -C <dir> .`), checkboxes "Publish a revision" (default on) and
"Replace unpublished changes" (`force`, default off), optional message → `uploadTask` (body = the file,
`Content-Type: application/gzip`, query `publish`, `force`, `message`, `group`: the manifest's name is looked up
and created in the target space). Result: revision → revision page, otherwise task page. `409 workspaceDirty` →
inline with a "Replace anyway" button (retries with `force=true`; in a group also when an untracked folder of that
name exists in the group workspace); `422 manifestInvalid` lists `details.errors` with `BuildErrors`; `422
invalidPath` shows `details.path`.

### 5.7 Task detail (`/tasks/:taskId`)

Header (`TaskHeader`): name, group badge of a group task, language badge, source badge (git: `url@ref:path`
and short commit), privileged badge, **"Unpublished changes"** warning badge when `workspace.dirty` (tooltip
"The workspace differs from the latest revision"; `dirty` compares with `latestRevision.packSha256`,
[api](api.md) §2), latest revision link with state badge (`team-a/echo@3` for a group task).

Navbar actions (icon + label; icon-only on narrow screens with the same aria-label):

| Action | aria-label | Enabled when | Behaviour |
|---|---|---|---|
| Open in editor | "Open in editor" | `features.editor` | → `/editor?task=<name>`, plus `&group=<group name>` for a group task |
| Publish | "Publish revision" | always | `PublishModal`: optional message, workspace status (fresh `getTaskWorkspace`), notice when not dirty and the latest revision is `queued`, `building` or `ready` ("Publishing returns the existing revision", [api](api.md) §4.10) → `publishRevision` → revision page (live build log) |
| Start scan | "Start scan" | `latestReadyRevision` set | → `/scans/new?revision=<taskId>@latest` |
| Pull from git | "Pull from git" | `source.kind === 'git'` | `pullGitTask {}` → toast "Pulled <short commit>" or "Already up to date"; `409 gitDiverged` → `ConfirmModal` "Local changes or a non-fast-forward remote. Overwrite the workspace?" → `pullGitTask {force: true}`; `409 invalidState` with `details.reason` `credentialNotInSpace` (the task or its credential moved) → `GitCredentialModal` "Choose a git credential" (the credentials of the task's space, or "None (public repository)"; for another user's personal task, which only admins reach, it lists `listCredentials?userId=<ownerId>` and shows "Only the owner can add a credential to their personal space." instead of "Add a credential") → `pullGitTask {credentialId}`, which stores the choice once the pull succeeds |
| Download workspace | "Download workspace" | always | anchor to `downloadTaskWorkspace` (`download` attribute) |
| Move task | "Move task" | always | `MoveModal` (§5.25) → `moveTask` → the page shows the moved task |
| Delete task | "Delete task" | always | `ConfirmModal` (type the task name) → `deleteTask` → 202 → `/tasks` with toast; `409 taskInUse` → toast "A scan still uses this task" with "Show active scans" (`/scans?task=<taskId>&state=creating,running,paused`, §5.11) |

Tabs (`?tab=`):

| Tab | Content |
|---|---|
| `overview` (default) | description; workspace card (files, size, pack hash short, `checkedAt`, "Check now" → `getTaskWorkspace`); latest and latest ready revision cards; source details with "Group" (`GroupBadge`) and "Created <time> by <creator>"; recent scans of this task (`listScans?task=<id>&limit=10`); recent test runs (`listTestRuns?limit=5`) |
| `files` | `TaskFilesBrowser`: left tree from `listTaskFiles?recursive=true` (≤ 5000 entries, `truncated` notice), right read-only viewer from `readTaskFile` (UTF-8 in a mono `CodeBlock` with line numbers; base64 content shows "Binary file, N bytes"; `truncated` notice above 1 MiB). A source switch "Workspace / Revision N" passes `revision`. A prominent "Open in editor" link; the UI does not edit files itself. |
| `revisions` | `RevisionTable` from `listRevisions` (number/ref, state badge, source kind, pack hash short, privileged, errors count, created, duration) with a state filter; row → revision page. The list is not polled: it is re-read when the polled task shows a published or changed revision (`latestRevision`, `latestReadyRevision` or `revisionCount` differ) and by "Refresh", which re-reads the task and the list; the files tab's source switch uses the same list |
| `test` | `TestRunPanel` (§5.8) |

### 5.8 Test run panel (task detail, tab `test`)

```
┌ Inputs ───────────────────────────────┐ ┌ Run ─────────────────────────────────────────────┐
│ Mode: (•) Schedule + run  ( ) One     │ │ state badge · draft image (cached) · duration     │
│       analysis                        │ │ BuildLog / LogView (live, SSE)                     │
│ Task config      [SchemaForm | JSON]  │ │ Analyses: seq · status · duration · result/error  │
│ Scan config      [SchemaForm | JSON]  │ │   (row → TestRunAnalysisSlideover)                 │
│  or Analysis config                   │ │ Summary: analyses / succeeded / failed             │
│ limit [5]  maxAttempts [1]  timeout   │ │ [Cancel test run]                                  │
│ [ Start test run ]                    │ └───────────────────────────────────────────────────┘
└───────────────────────────────────────┘  History: last test runs (listTestRuns) → load one
```

- Schemas: the draft's schemas are unknown until the test run has built, so the forms use the
  description of `latestRevision` (or the last test run's `description` when it is newer). When no
  description exists yet, the forms start in raw JSON mode with `{}`. After a run, if the test run's
  `description.schemas` differ, a banner says "Schemas changed in your workspace; the form now uses the
  new schemas" and the forms re-render.
- Upload fields (`UploadField`) list the uploads of the task's space, because a test run references only uploads
  of its task's space: `?group=<id>` for a group task, `?userId=<ownerId>` for another user's personal task (admins),
  otherwise the caller's personal space. For another user's personal task "Upload a list" is disabled with the note
  "Only uploads of the owner's personal space fit; a new upload would land in your own personal space." The upload
  fields of the new scan form follow the same space logic (§5.12).
- Mode "One analysis" sends `analysisConfig` (schedule skipped); mode "Schedule + run" sends `scanConfig`
  and `limit` (1–50, default 5). `maxAttempts` 1–5 (default 1), `timeoutMs` entered in seconds (default
  from the manifest).
- Start → `testTask` (no `wait`) → `useTestRunStream(testRunId)` opens `EventSource('/api/test-runs/<id>/stream')`:
  `state` updates the badge, `log` appends to `LogView` (build lines grouped under "Build", runtime lines
  prefixed with the seq), `analysis` appends/updates a row, `error` adds a `BuildErrors` entry, `end` closes
  the stream and replaces the summary. On stream error the panel falls back to polling `getTestRun` every
  2 s until the run settles.
- Files of test-run analyses render in `TestRunAnalysisSlideover` as buttons "Download <name>" with the
  size: `getTestRunFileDownload` returns a presigned link, opened in a new tab (`noopener`; the forced
  attachment makes it a download). There is no image preview; scan results use `FileChip` (§5.13.3). Without
  `features.downloads` (through the tunnel, whose pages cannot reach S3) the buttons are disabled, with the reason
  as tooltip.
- Cancel (aria "Cancel test run") → `cancelTestRun`.
- Unsent inputs are kept per task in UI prefs (§14) **without** `writeOnly` fields. Which values are secret
  is known only from a description, so while the forms have none (no revision, no described test run) only
  the mode, `limit` and `maxAttempts` are stored. With one, each config keeps only the properties its
  schema declares (a property a newer workspace schema added may be `writeOnly`) and loses the values at
  `description.secretPaths`; a description that arrives or changes stores the draft again.

### 5.9 Revision detail (`/tasks/:taskId/revisions/:revision`)

- Header: ref `echo@3` (`team-a/echo@3` for a group task) with the group badge, state badge, message,
  created/started/finished and build duration, privileged badge; actions "Start scan" (ready only, →
  `/scans/new?revision=<taskId>@<number>`), "Download source" (anchor `downloadRevisionSource?redirect=true`), "Bundle" (opens `BundleModal`; enabled for ready revisions
  that are not privileged, otherwise disabled with the reason as tooltip, `canBundle` in `utils/bundles.ts`),
  "View files" (→ task `files` tab with `revision`). "Download source" redirects to a presigned S3 URL, so it is
  disabled with a tooltip without `features.downloads` (through the tunnel); so is "Download bundle" below, while
  creating a bundle and its commands stay.
- **Bundle** (`BundleModal`, "Bundle of `<ref>`", mounted only while open): the warning "A bundle contains the
  complete task image, including every file of the task folder. Anyone with the file can run and inspect it."
  first; without a bundle (404) a short explanation and "Create bundle" (`createRevisionBundle`); while the
  bundle is `queued` or `running` its state badge (`StatusBadge` kind `bundle`) in a `role="status"` element and
  the elapsed time next to it, which ticks every second and is therefore outside the live region (not
  announced); when `ready` the platform, size, expiry, file name, SHA-256 and runtime version, "Download
  bundle" (navigates to `download.url`, read again with `getRevisionBundle` when the link expires within 30 s)
  and the recipient's `commands` as copyable `CodeBlock`s titled "Load once", "Run" and "Describe"; when `failed`
  the error (`message (code)`) and "Try again" (`createRevisionBundle?rebuild=true`). Errors of the create are
  shown inline, not as a toast.
- Facts (`dl` grid): source kind, pack hash, files, packed bytes, git `{url, ref, path, commit, dirty}`,
  base image ref and digest, image repository, digest, size, platform `os/arch`, connector language and
  version, protocol version, schedule (`template:<name>` or `custom`).
- **Errors** (failed only, shown first): `BuildErrors` list: phase badge, `file:line:column`, message.
- **Build log** (`BuildLog`): incremental `getRevisionBuildLog?afterLine=<n>&limit=1000` every 1 s while
  the revision is `queued` or `building` and until `complete`; lines grouped by `phase` (`pack`, `static`,
  `build`, `describe`, `check`, `push`) with collapsible phase headers, `error` lines tinted, auto-scroll
  while at the bottom (toggle aria "Follow log"), also when the log mounts with its lines already loaded
  (`useFollowScroll`, shared with `LogView`).
- **Describe** (`DescribeView`, ready revisions): `UTabs` "Task config", "Scan config", "Analysis
  config", "Result"; each shows a `SchemaTable` (property path, type, required, default, constraints,
  description, badges `secret` (`writeOnly`), `upload`, `file`, `deprecated`, `read-only`; a nullable
  property, `anyOf: [X, {type: "null"}]`, takes them from X unless the wrapper sets the keyword) with a
  "Raw JSON" toggle; below: settings
  defaults table (`settingsDefaults`), warnings list, normalised manifest (JsonView).

### 5.10 Editor (`/editor`)

- The editor shows the caller's personal workspace and, mounted when it starts, the group workspace of every group
  the caller is a member of at `/home/coder/groups/<group name>` ([editor](editor.md)).
- On mount `getEditor`. "Open" requests `createEditorSession {open: <task name from ?task>}` or
  `{openScript: <script name from ?script>}`, plus `group: <group name>` from `?group=` for a group's folder (the
  UI never sends a qualified name). An unknown task or script shows the phase `taskMissing` or `scriptMissing`,
  whose text names the group ("The group <g> has no task of this name, or you are not a member of it."); the returned
  `url` (`<SCANTOR_EDITOR_URL>/_auth?code=…`, valid 60 s, single use) becomes the `src` of a full-height
  `<iframe title="Editor" allow="clipboard-read; clipboard-write">` inside the panel body. The editor
  origin is same-site with the dashboard, so its host-only cookie works inside the frame ([editor](editor.md)).
- While the editor is `starting`: placeholder "Editor is starting…" with a spinner; poll `getEditor`
  every 2 s; once `running`, request a fresh session URL (codes expire) and mount the iframe.
- Navbar: state badge, a "<n> groups" badge (`data-testid="editor-groups"`, tooltip: the mounted groups from
  `getEditor.groups`), idle timeout ("stops after N min idle", from `idleTimeoutMs`), "Open in new tab"
  (requests a fresh session URL, then `window.open(url, '_blank', 'noopener')`), "Stop editor" (aria "Stop
  editor", `ConfirmModal`) → `stopEditor`.
- Groups that changed since the start: mounts are fixed when the editor starts, so joining a group needs a restart
  (leaving one, or the group's deletion, stops the editor on the server). While `getEditor.restartRequired` is true,
  a "Restart editor" navbar button and an alert "Your groups changed" (`data-testid="editor-restart-notice"`)
  appear. "Restart editor" asks for confirmation (open tabs reconnect, unsaved changes in them are lost), then runs
  `stopEditor` and `createEditorSession` for the same folder. A `409 invalidState` with `details.restartRequired`
  from `createEditorSession` (a group joined after the start) shows the phase `groupNotMounted`: "The group <g> is
  not in the editor yet" with "Restart editor".
- A start failure (`error` of `getEditor`, the last `editors.error`, [api](api.md) §4.18) renders as an alert
  with "Retry". `429 tooManyRequests` from `createEditorSession` (all `SCANTOR_EDITOR_MAX_RUNNING` editor
  slots busy) renders as an alert "Too many editors are running; try again later".
- Through the tunnel the page is not offered (page meta `tunnel: false`, §4.1): the editor origin is not served
  there, and `/api/editor/*` answers 404.

### 5.11 Scans list (`/scans`)

- Toolbar: state filter (`USelectMenu` multiple over scan states, default all except `deleting`/
  `deleted`), task filter (`USelectMenu` over `listTasks?q=<typed text>`, debounced 300 ms, so every task can
  be found; group tasks are labelled `<group>/<name>`, because names repeat across spaces; the remembered or
  linked task is loaded with `getTask` to show its name), `GroupFilter` (§5.25). The filters are
  remembered (§14); `?task=<taskId>`, `?state=<state,…>` and `?group=<…>` take precedence over the remembered ones
  and are dropped from the URL at the first filter change.
- `ScanTable` columns: name (or short id) + id chip, group (`GroupBadge`, also in the compact table), `task@N`
  link (`revision.ref`, qualified for a group task; plain text when the task lies in a space the caller cannot
  access, [api](api.md) §4.13), state badge (+ amber triangle with `conditionsCount` when
  > 0), progress bar + `terminal / total` + percent, rate (`stats.ratePerMin` /min), ETA, `workers × processes`,
  "Created by" (for admins, and whenever a row is a group scan; `useUserLabels`), created (relative), completed
  (relative).
- Row actions (`UDropdownMenu`, aria "Scan actions"): Open, Pause, Resume, Cancel, Restart, Move, Delete, each
  enabled per `scanActions(scan)`; Move (`MoveModal`, §5.25) in every state but `deleting` and `deleted`.
- Navbar action "New scan". Polls every 10 s (§9).

### 5.12 New scan form (`/scans/new`)

Sections in one `UForm` (static parts validated by `startScanBody` from `#shared/schemas/scans`, config
parts by the JSON-Schema validator, §6):

1. **Revision**: `RevisionPicker`: task (`USelectMenu` searching `listTasks?q=<typed text>`, debounced 300
   ms, group tasks labelled `<group>/<name>`; the task of `?revision=` is loaded by id or personal name with
   `getTask`, a qualified name with `listTasks?group=&q=`, §4) → revision (`USelect`:
   "latest" + ready revisions from `listRevisions?state=ready`) → `getRevision` loads the description.
   Choosing another task starts at "latest" again; only the answer to the latest task and revision choice
   is applied.
   Shows the group badge of a group task, language, schedule kind (`template: tranco` / `custom`), privileged
   badge, and a warning when the scan's space lacks the privileged-task permission for a privileged revision
   (start disabled): the caller's `canRunPrivileged` (`getAccount`) for a personal scan, the group's
   (`getGroup`, which members may read) for a group scan. A revision of another user's personal task (which only
   admins can pick) is refused with "This task is in another user's personal space. Scans start only on tasks of
   your personal space or of a group.", and Start stays disabled.
2. **Name and group**: name (optional, ≤ 100) and `GroupSelect` (§5.25). The group defaults to the revision's
   task's group, else Personal, and follows a revision change; `?group=` overrides it for the first revision. The
   body always carries `group` (an id, or `null` for personal). Upload fields list and create the uploads of the
   chosen group (`?group=`), or of the caller's personal space.
3. **Task config**: `SchemaForm` on `description.schemas.taskConfig` with "Edit as JSON" toggle.
4. **Scan config**: `SchemaForm` on `description.schemas.scanConfig` with "Edit as JSON" toggle;
   `"x-scantor": "upload"` fields render `UploadField` (select an existing upload from `listUploads` or
   upload a newline-separated file via `createUpload`, showing lines and size).
5. **Scaling**: `workers` (1 … `limits.maxWorkersPerScan`) and `processes` (1 …
   `limits.maxProcessesPerWorker`) as `UInputNumber`, prefilled from `settingsDefaults`. A derived line:
   "Total: W runner workers × P processes = W·P concurrent analyses; per worker: P×cpus CPUs, P×memoryMiB +
   256 MiB memory".
6. **Limits** (collapsible "Advanced settings"): timeout (seconds → `timeoutMs`), `maxAttempts` (1–20),
   backoff (`initialMs`, `factor`, `maxMs`, `jitter`), resources per process (`cpus`, `memoryMiB`),
   `maxAnalysesPerProcess`, node selector (`pool` default `shared`, labels via `KeyValueEditor`). Only fields
   that differ from `settingsDefaults` are sent. For admins only, the section ends with "Node allocations"
   (`NodeAllocationsFields`, [nodes](nodes.md) §12.9): rows of node (a `USelectMenu` over `listNodes`; nodes outside
   the node selector and nodes of other rows are disabled), "Allocated workers" and "Scan node limit" (both optional,
   placeholders "none" and "no limit"), "Add node allocation", "Remove node allocation of <node>", and the line
   "A of W workers allocated; F floating". A row problem the server would refuse (a node twice, no value, an
   allocation above its limit) or allocations above the workers disable "Start scan"; the rows go out as
   `nodeAllocations`, and the issues of a 400 at `nodeAllocations.<i>` show at their row.
7. **Estimate and confirmation** (template schedules only, `description.schedule.kind === 'template'`):
   after the scan config validates, `estimateTemplate(template, {scanConfig})` runs debounced 500 ms and
   shows `EstimateBadge`: "≈ 100,000 analyses" (or "exactly"), "unknown" when `expectedTotal` is null.
   `tooLarge` → error "Above the instance maximum" and Start disabled. `confirmationRequired` → a required
   checkbox "I want to start about N analyses" which sets `confirm: true`. Custom schedules show "The
   number of analyses is known after scheduling starts".
8. **Summary + Start scan** (aria "Start scan"; the summary line names the target: the group or "personal") →
   `startScan` → `/scans/:id`.

Errors: `422 configInvalid` maps `details.issues[].path` (JSON pointers) onto form fields (§6.4) and
scrolls to the first; `422 confirmationRequired` (race with a changed estimate) shows the checkbox with
`details.expectedTotal`; `422 scanTooLarge`, `403 privilegedNotAllowed`, `409 revisionNotReady`,
`503 brokerAlarm` show a form-level `UAlert`. The form never sends `writeOnly` values back from an existing
scan (restart is server-side, §5.13).

### 5.13 Scan detail (`/scans/:scanId`)

**Header** (`ScanHeader`): name (or id), id chip, `GroupBadge` (for admins "personal · <owner>" on another user's
scan), link to `task@N` revision (qualified for a group task; plain text when the task lies in a space the caller
cannot access), state badge with `stateReason` ("Paused: failure
rate", "Failed: scheduling failed", …), round badge when `round > 1`, privileged badge when
`revision.privileged`, "Restarted from <link>" when `clonedFrom`, "Created by <creator>" (for admins and group
scans), created/started/completed (relative with absolute tooltip). A scan that is not found says it does not
exist or is in a space the caller cannot access (another user's personal space, or a group the caller is not a
member of).

**Controls** (`ScanControls`, icon + label buttons; availability from `scanActions(scan)`; disabled
buttons show the reason as tooltip):

| Control | aria-label | Allowed states | Behaviour |
|---|---|---|---|
| Pause | "Pause scan" | `running` | `pauseScan` |
| Resume | "Resume scan" | `paused` | `resumeScan` (`409 revisionUnavailable` → alert) |
| Scale | "Scale scan" | `creating`, `running`, `paused` | `ScaleModal`: workers, processes (bounds from `/api/info` limits; at least the sum of the node allocations, with a help text when that is above 1), derived resource totals → `scaleScan` |
| Node allocations | "Node allocations" | `creating`, `running`, `paused`; admins only (nobody else sees the control) | `ScanNodeAllocationsModal` ("Node allocations of <scan>", [nodes](nodes.md) §12.9): `NodeAllocationsFields` (§5.12 step 6) prefilled with the scan's node allocations, and "Runner workers" prefilled with the larger of the workers and the allocations' sum; "Save node allocations" sends the whole list (`replace: true`) and `workers` when changed → `updateScanNodeAllocations` (`toast: false`), toast "Node allocations saved"; issues at `nodes.<i>` show at their row, others above the buttons |
| Cancel | "Cancel scan" | `creating`, `running`, `paused` | `ConfirmModal` ("In-flight analyses are aborted; queued ones are dropped") → `cancelScan` |
| Retry failed | "Retry failed analyses" | `running`, `completed`, `failed`, `cancelled` with `scheduling.state ∈ {done, failed}` (not `retrying`: no retry job active) and `stats.failed + stats.lost > 0` | `ConfirmModal` ("Retry up to N failed or lost analyses in round R+1. Lost analyses without a stored config and cancelled analyses are not retried; restart the scan for those.") → `retryFailedAnalyses` → job progress inline (`getJob` every 2 s); `409 nothingToRetry` → toast |
| Restart | "Restart scan" | all except `deleting`, `deleted` | `RestartModal` (the new scan stays in the same group or personal space): name (default "<name> (restart)"), workers, processes → `restartScan` → navigate to the new scan |
| Move | "Move scan" | all except `deleting`, `deleted` (tooltip "Deleted scans cannot be moved") | `MoveModal` (§5.25) → `moveScan` → the page shows the moved scan |
| Delete | "Delete scan" | `completed`, `failed`, `cancelled` | `ConfirmModal` (type the scan name or id) → `deleteScan` → `/scans` + toast; the job continues server-side |
| Export | "Export results" | all except `deleting`, `deleted` | `ExportModal` (§5.13.6) |

Tabs (`?tab=`): `overview` (default), `results`, `query`, `workers`, `events`, `exports`.

#### 5.13.1 Overview

- `ScanProgress`: `UProgress` with `progress.percent` (indeterminate when `progress.total` is null),
  text "39,913 / 100,000 analyses (39.9 %)", scheduled count (`scheduling.confirmed`) with the scheduling
  state badge (`pending`, `running`, `done`, `retrying`, `failed`), rate "8,100 / min" and ETA "≈ 7 min"
  (`etaSeconds`, hidden when null). `data-testid="scan-progress"`.
- `ScanStats`: tiles pending, retrying, succeeded, failed, lost, cancelled; each tile links to the results
  tab filtered by that status; a caption "exact as of <recountedAt>" or "live estimate".
- `ScanHealth` (conditions panel, `data-testid="scan-health"`): "Healthy" with a green check when
  `conditions` is empty; otherwise one `ConditionItem` per condition sorted by severity, with icon, a
  title per type, `reason`, `message`, `since` (relative) and type-specific details:

| Condition | Details rendering |
|---|---|
| `workersPending` | `count` and a reasons table (`noNodes` "No online node matches", `archMismatch`, `selectorMismatch`, `insufficientCapacity`, `userMaxWorkers` "The worker limit of the personal space is reached", `groupMaxWorkers` "The worker limit of the group is reached", `dindUnavailable`, `diskLow`, `pullLimit`, `optOutNotApplied`, `nodeAllocation` "The nodes the runners are allocated to cannot take them now", `scanNodeLimit` "Every matching node holds the scan's node limit") |
| `crashLoop` | worker id and node (a link to the node page for admins only), exit code, OOM badge, restarts, `logTail` in a `LogView` (ANSI stripped) |
| `imagePullFailed` | node, message |
| `workerErrors` | worker, `ScantorError` (type, phase, message) |
| `schedulerRestarting` | restarts, latest error |
| `schedulingFailed` | `ScantorError` with phase and message (for example "schedule() is not deterministic") |
| `topologyFailed`, `brokerAlarm` | message / alarms list |
| `breakerTripped` | ratio, attempts, window, and a "Resume scan" button |
| `stalled` | number of analyses recorded as lost |
| `clockSkew` | node, offset in ms |

- `ScanSettingsCard`: effective settings (`dl`; a scan with node allocations adds "Node allocations",
  `<node>: N workers, limit M` per node joined by "; " with a deleted node as "<short id> (deleted node)", and
  "Floating workers"), task config and scan config (JsonView; `"***"` values
  render as a lock icon + "secret"), template resolutions from `scheduling.resolved` (template, resolved
  scan config, provenance such as list id, month, source URL, SHA-256, fetched at, expected total), and
  `scheduling.error` when set.

#### 5.13.2 Results

- `ResultsFilterBar`: status multi-select (→ `listAnalyses?status=`), "Go to seq" (`afterSeq = seq − 1`),
  "Advanced filter" (a JSON filter; switches the table source to `queryAnalyses {filter, projection,
  limit, afterSeq}`), column picker (a choice in the picker is persisted per task id, §14; the defaults
  are never stored, so they follow each revision's schema, and stored columns the revision's Result
  schema lacks are dropped, falling back to the defaults when none remain), auto-refresh switch (default
  on while the scan is `running`).
- `ScanResultsTable` (`UTable sticky virtualize`, fixed height): columns seq (mono), status badge, attempt,
  round (when > 1), duration, error type and message (truncated), up to four result columns (default: the
  first four top-level properties of the Result schema from `getScanRevision(scan.id).description.schemas.result`,
  the pinned revision read through the scan, so it works also when the task lies in a space the caller cannot
  access, such as a moved scan or a group scan of a personal task; FileRef columns render a `FileChip`), finished at.
- The table requests a projection with `fields=id,seq,status,attempt,round,error.type,error.message,timings,files,<result columns>`
  so large results never load in the list. Page size 50 with "Load more" and infinite scroll
  (`afterSeq` = last seq); at most 5000 rows stay in memory, after which the table says "Use the query
  console or an export for more".
- Auto-refresh reloads the loaded range (capped at the first 1000 rows) every 10 s; rows loaded beyond the
  first 1000 keep their last loaded values, so the table never shrinks under the user's scroll position.
- Row click → `AnalysisSlideover` (`?analysis=<seq>`).

#### 5.13.3 Analysis detail (`AnalysisSlideover`)

`USlideover` (right, wide) loading `getAnalysis(<scanId>-<seq>)`, and the revision's `fileRefPaths` through
`getScanRevision`:

| Section | Content |
|---|---|
| Header | analysis id (copy), status badge, attempt/round, worker and node as id chips (copy; admins get a link to the node), timings (scheduled, started, finished, duration) |
| Config | JsonView of the analysis config (secrets already masked by the API) |
| Result | JsonView; objects at `description.fileRefPaths` render as `FileChip` (name, size, content type, SHA-256 tooltip, "Download <name>" button → `getFileDownload` → `window.location.assign(url)`; for `inline` images a preview `<img>` with the presigned URL). Without `features.downloads` (through the tunnel) the button is disabled with the reason as tooltip and no preview is loaded |
| Error | type badge, phase, retryable, message, `details` JsonView, `stack` in a collapsible mono block |
| Attempts | `AttemptsTable`: attempt, round, started, duration, error type and message, worker, node, expandable `logTail` |
| Logs | `logTail` of the final attempt in `LogView` (ANSI stripped, wrap toggle) |

Actions: "Copy as JSON", "Query similar" (opens the query tab with `{"error.type": <type>}` or `{"seq":
<seq>}` prefilled). Everything is rendered as text; result values that look like URLs are not linkified.

#### 5.13.4 Query console

- Mode switch "Query | Aggregate" (`UTabs`).
- Query: JSON editors (`UTextarea` mono, JSON-validated on input) for `filter` (default `{"status":
  "failed"}`), `projection`, `sort`, plus `limit` (default 20, ≤ 1000) and `afterSeq`. Aggregate: `pipeline`
  (default `[{"$group": {"_id": "$error.type", "n": {"$sum": 1}}}]`) and `limit`.
- "Run" (aria "Run query", `Ctrl/⌘+Enter`) → `queryAnalyses` / `aggregateAnalyses`. Output toggle
  "JSON | Table" (table only when items are flat objects); "Load more" uses `nextCursor` (query mode
  without `sort`) with the body of the query that produced the shown items, also after the editors
  changed; `truncated` notice for aggregations.
- Errors stay inline (no toast): `400 queryRejected` highlights `details.path`, `504 queryTimeout`, `429
  tooManyRequests`.
- "Export these results" (query mode) opens `ExportModal` with the filter prefilled.
- The last 20 queries per scan are kept in UI prefs (§14) and listed as "Recent".

#### 5.13.5 Workers

- `WorkersTable` from `listScanWorkers` (state filter, default active states): short id, role badge,
  state badge with `stateReason`, node name (a link to the node page for admins only), processes `desired / applied / running`, restarts, last exit
  (code, OOM badge), runtime version, last seen, started. Row action "Logs" (aria "Show worker logs") →
  `WorkerLogsModal`: `getWorkerLogs?wait=20&tailBytes=65536` shows a `LogView` with "Collected <time>",
  `truncated`, and "Refresh". The table loads when the tab opens and again from the start on every filter
  change, also for a terminal scan. It polls while the scan is not terminal or the scan still counts active
  or pending workers (a finished scan's workers drain and stop after it ended) (§9), and is read once more
  when that ends; a terminal scan's table is read again when its tab opens again.
- `InflightTable` from `listInflightAnalyses`: analysis id (opens the slideover), seq, attempt, round,
  running for (live duration), worker, node, progress; "updated <time>" caption.

#### 5.13.6 Events and exports

- Events: `EventTimeline` (`UTimeline`) from `listScanEvents` (type filter by prefix `scan.`/`worker.`,
  `Load more`): time, level icon/color, type, message, `data` JsonView on expand.
- Exports: `listExports?scanId=` table (`ExportsPanel`): format, state badge (a running parquet export adds the
  share of seqs it covered, `parquet.progress`, in whole percent), rows, size (of a parquet export only its own
  objects, with the tooltip "<n> bytes of tables and download lists; files are linked, not copied"), files (of a
  parquet export `parquet.files.listed` and `parquet.files.listedBytes`, otherwise a dimmed dash), selection, created, expires and
  the row actions. A ready JSON Lines or CSV export has "Download" (`download.url`, navigation; "Download <format>
  export <id>"); a ready parquet export has "Download links" (`i-lucide-link`, "Download links of parquet export
  <id>"), which opens `ExportLinksModal` and is enabled through the tunnel too. Delete asks first (`ConfirmModal`
  "Delete export?"; for a parquet export "The parquet export of <rows> rows, its tables and its download lists are
  deleted, and its download links stop working. The scan's files and files already downloaded stay.").
- `ExportModal` ("A background export writes files you can download for the retention period."): format ("JSON
  Lines (.jsonl)", "CSV (.csv)", "Parquet (tables and download lists)" with the description "Typed tables for
  DuckDB, Polars or pandas, plus wget and aria2c lists of every file of the selected analyses. Files are linked, not
  copied."), status quick filter or JSON filter, `fields` (comma-separated dot paths, CSV default columns hint;
  hidden for parquet and never sent with it) → `exportScan` (no `wait`). Issues at `filter` and (for JSON Lines and
  CSV) `fields` show at their field; any other refusal, such as `exportLimitReached` (the scan has as many parquet
  exports as allowed), shows as the form's alert. The row polls `getExport` every 2 s
  until `ready`/`failed`, then a toast: "Export ready" with "<rows> rows, <size>" and a "Download" action, or for a
  parquet export "<rows> rows, <listed files> files (<size of the listed files>)" with "Show download links" (`openLinks`, also
  through the tunnel). Like every poll (§9) it pauses while the tab is hidden and doubles its interval after each
  failure up to 60 s; it ends when the export expired, was deleted, or the API refuses it (a 4xx other than 429).
  An export started elsewhere ("Export results" in the scan controls, "Export these results" in the query console)
  is followed the same way and shows at the top of the open exports table without a reload. The UI always uses
  background exports (never `exportScanInline`). Without `features.downloads` (through the tunnel) exports are still
  created, but "Download" and "Download export manifest" are disabled with a tooltip and the toast of a JSON Lines or
  CSV export has no "Download" action.
- `ExportLinksModal` ("Download links of parquet export <id>", modelled on `BundleModal`, `:content="dialogContent"`):
  reads `getExportLinks` each time it opens and drops the links when it closes, never into module state, because
  they are a secret bound to the signed-in user; an answer that arrives after a newer read or after the close is
  dropped. Facts: rows, parts, tables and lists (`BytesText` of `bytes`), files (count and size of the listed files:
  `parquet.files.listed` and `listedBytes` until the links arrive, then `files` of the links, plus "<n> not in the
  download lists" when `parquet.files.unlisted > 0`), expires (`RelativeTime`) and, once the
  links arrived, SHA256SUMS (`IdChip` of `sums.sha256`, "Copy SHA-256 of SHA256SUMS"). The warning alert "Keep
  these commands secret" ("Anyone with these commands can download this export and every file it lists until it
  expires, its links are revoked or you lose access to the scan. Treat them like a password."); through the tunnel
  the hint `data-testid="export-links-tunnel-hint"` "These commands work only where <public URL> and its file
  storage are reachable, not through the tunnel URL.". Then one `CodeBlock` (`wrap`) per command of
  `exportCommandBlocks` (`app/utils/exports.ts`), with its title and copy label: "Tables with wget" / "Copy wget
  command for the tables", "Verify the tables" / "Copy verify command for the tables", "Tables and files with wget"
  / "Copy wget command", "Tables and files with aria2c" / "Copy aria2c command", "Verify the download" / "Copy
  verify command", "Query with DuckDB" / "Copy DuckDB command", "With the scantor CLI" / "Copy scantor command".
  Footer: "Revoke links" (confirm "Revoke links?",
  "Every download link of this export stops working, including links you shared. You get new ones here." →
  `revokeExportLinks` → the links are read again → toast "Links revoked"), "Download export manifest"
  (`useExports().downloadManifest`: after `downloadsAvailable()`, `parquet.manifest.download.url`, read again with
  `getExport` when it expires within 30 s; disabled with the tooltip of `downloadsUnavailableText` without
  `features.downloads`) and "Close".

### 5.14 Templates catalog (`/templates`)

One `TemplateCard` per `listTemplates` item: title, name (mono), description, "pins inputs at scan start"
badge when `resolves`, collapsible `SchemaTable`s for the scan config and analysis config schemas, the
example scan config and analysis config (JsonView), and "Estimate" (a `SchemaForm` on the scan config
schema + button → `estimateTemplate`, showing expected total, `exact`, `confirmationRequired`, `tooLarge`).
A note links to the authoring guides ([templates](templates.md) is the internal reference).

### 5.15 Nodes (`/admin/nodes`, `/admin/nodes/:nodeId`)

- Two views, the tabs "Canvas" and "Table" in the toolbar (aria "Node views", `?view=table` for the table, the node
  canvas without it or with `?view=canvas`). Only the open view polls: the node canvas reads `getNodeOverview` every
  5 s, the table `listNodes` every 10 s (§9). "Refresh" re-reads the open view and "Add node" works in both (the canvas
  re-reads after a create); the state and pool filters belong to the table.
- Node canvas (`NodeCanvas`, drawn with vue-flow, test id `node-canvas`): a dotted area that fills the panel, at least
  32 rem high so the page still scrolls on small screens. The wheel zooms the canvas, except over the scrolling lists of
  the cards (`nowheel`); links in cards carry `nodrag`, their controls `nodrag` and `nopan`, so a press on them neither
  drags the card nor pans the canvas (the built-in node's card, which does not drag, pans it elsewhere).
  - The master card (`NodeCanvasMasterCard`, the parent node (vue-flow's `parentNode`) of the built-in node's card):
    "Master" with the version, the health badge (status kind `health`) and "Nodes report every <n>s"
    (`statusIntervalMs`: the live interval while node metrics are watched, [nodes](nodes.md) §7.2). "Health": the four
    components with their state, and RabbitMQ's alarms. "Services": the compose services of the master's Docker engine
    with their state (Docker's health while one runs with a healthcheck, else its container state: status kind
    `masterService`), CPU and memory, or "The master's Docker engine cannot be read." "Waiting for placement": the
    workers of active scans that wait for a node, then per scan (a link, most waiting workers first) its waiting
    workers and the reasons with their counts (the labels of §5.13.1).
  - A node card (`NodeCanvasNodeCard`) for the built-in node inside the master card and for every remote node on the
    right: the name (a link to the node page), "built-in" pill, state badge, "cordoned" badge, the menu "Node actions for
    <name>" (the table's menu without Edit: "Show join command", "Rotate token", "Revoke token", Delete, with the same
    confirmations and the built-in node's restrictions and label), pool, `os/arch`, version, the first six labels ("+n"
    for the rest), the warnings of the table as lines, "Workers <active> / <capacity>" with a bar and the admin worker
    limit when set, "Workers use <cores> · <memory>", and four tiles: CPU (usage, cores, load), Memory (usage, used of
    total), Disk (usage of Docker's storage filesystem, free of total) and Network (received, sent), each with a
    sparkline of the last 15 minutes (`MetricSparkline`, an SVG image whose name carries the current value) and, for the
    ratios, a gauge (from 75 % warning, from 90 % error: status kind `usage`). Without node metrics the tiles give way to
    "No node metrics reported yet."; a metrics helper that is not ready adds a line (status kind `metricsHelper`):
    "Metrics helper starting: network metrics follow shortly", "Metrics helper disabled (SCANTOR_NODE_METRICS_HELPER):
    no network metrics" or "Metrics helper failed: <reason>" (the readable text of its error code, [nodes](nodes.md)
    §6.13).
  - "Scans on this node" in a node card: per scan on the node (a link, by name; also a scan that only has a node
    allocation there) its runners and scheduler and its node allocation and scan node limit ("allocated 3 · limit 4"),
    then a chip per worker: the color of its state (status kind `worker`), a square for a runner, a circle for the
    scheduler, and a tooltip and an accessible name with its short id, scan, role, state, processes, CPU and memory. A
    card draws at most 60 chips, "+n more" closes a scan's cut list, and "+n more workers not listed" counts the active
    workers beyond the 200 of the overview. "No workers on this node." without any.
  - Node allocations in a node card ([nodes](nodes.md) §12.9), each sent as that node's entry only
    (`updateScanNodeAllocations` with `nodes: [{nodeId, workers, maxWorkers}]`, merged into the scan's other entries,
    `toast: false`): "Edit node allocation of <scan> on <name>" (a pencil next to a scan that is creating, running or
    paused) opens `NodeScanAllocationEditor` in the card, "Allocated workers" and "Scan node limit" (empty: none) with
    "Save node allocation of <scan>" and "Cancel editing the node allocation of <scan>"; an allocation above the limit
    shows "The allocated workers must be at most the limit" and one above the scan's workers "The scan has only <n>
    runner workers: scale the scan first (“Scale scan” on its page)." before any request, the server's issues show
    below the fields as sentences (a sum of the node allocations above the scan's workers adds "Scale the scan first
    (“Scale scan” on its page) or lower its node allocations on other nodes (“Node allocations”)." instead of the
    server's advice to raise workers in the same request, in "Allocate scan" too), and emptying both removes the entry
    ("Saving without both values removes the node allocation."). "Allocate scan" (named "Allocate scan to <name>")
    opens `NodeAllocateScanModal` "Allocate a scan to <name>": "Scan to allocate" searches the scans that are
    creating, running or paused in every space (`listScans?state=…&q=`, debounced), the chosen scan is read
    (`getScan`) for "<n> runner workers; <m> allocated on <k> nodes, <f> floating." and its entry for the node, and
    "Save node allocation" stays disabled until a value changes; a node the scan's node selector excludes, an
    allocation above the limit and allocations above the scan's workers are explained first. Both toast "Node
    allocation saved" (or "Node allocation removed") with "<scan> on <name>", and the canvas reads the overview again.
  - The footer of a node card: the switch "Cordon" (named "Cordon <name>", `updateNode` `{cordoned}`, disabled with a
    spinner while it saves; toasts "Node <name> cordoned" or "Node <name> no longer cordoned", an error toast
    otherwise), "Edit node <name>" (`NodeFormModal`: pool, labels, admin worker limit, cordon), "Edit overrides of
    <name>" (`NodeDaemonOverridesModal` from the overview's `daemonConfig`, "Daemon overrides of <name> saved"; while
    `editOverridesBlocker` names a reason it stays focusable with `aria-disabled`, and its name and tooltip read "Edit
    overrides of <name>: <reason>") and "Open details of <name>" (a link to the node page). After every change made on
    the canvas the page reads the overview again (`reload`), and the answer of a poll that was already in flight is
    dropped.
  - An edge from the master to every remote node, styled by the node's state: online solid, with moving dashes while a
    worker of the node runs (still for users who prefer reduced motion), offline dashed in the error color, pending and
    revoked thin and faded. Up to six remote nodes the edges are labelled with the node's host network rate ("↓
    1.5 MiB/s · ↑ 200 KiB/s"); every edge is an image named "Master to node <name>: <state>, receives …, sends …".
  - Every card is a focusable group named by its aria-label ("Master: health <status>, version <version>", "Node
    <name> (built-in): <state>, cordoned, <n> of <capacity> workers"). Nothing is selectable, connectable or deletable,
    and the keyboard does not move cards.
  - The master and the remote node cards can be dragged; the built-in node's card moves with the master (a drag on it
    pans the canvas). The positions and a viewport the user zoomed or panned to are kept per browser (§14). Cards
    without a position take the auto layout's: the master at the left, the remote nodes in a grid to its right with
    ⌈√n⌉ columns (at most four), each row as high as its tallest card and the grid centered on the master when it is
    lower; on first draw the measured card sizes replace the estimated ones. A card whose slot another card already
    covers (a node added while the canvas is open, or since the positions were stored) takes the first free slot of
    that grid instead, row by row and on below the last row, so it never lands on another card. The first visit fits
    the cards into view. The controls at the top right are "Zoom in", "Zoom out", "Fit view" (also forgets the stored
    viewport, so the next visit fits again) and "Arrange nodes" (back to the auto layout, forgetting the stored
    positions and viewport); a legend of the worker chips sits at the bottom left, and from six cards on a minimap
    ("Overview of the node canvas") at the bottom right.
- Table view: `NodeTable` from `listNodes` (filters state, pool; a filter change reads the list at once, and only the
  latest read is applied; a pool that is no slug shows "A pool is 1–64 lowercase letters, digits or
  hyphens." under the filter instead of a request): name (mono) + "built-in" pill, state badge, cordoned
  badge, pool, labels (chips), arch, CPUs, memory, free disk, "CPU usage" and "Memory usage" of the latest node
  metrics (`Node.metrics`; the cores and load, or used of total memory, as their title; warning from 75 %, error from
  90 %, status kind `usage`; – without node metrics), workers `activeWorkers / capacity`, DinD
  mode, version, last seen (relative), warnings: egress deny not applied (`info.egressDenyApplied ===
  false`), "Network not isolated" (`info.networkIsolated === false`, [nodes](nodes.md) §6.8), clock offset > 2 s,
  node resolver `failed`, `degraded` or `unreachable` ("Node resolver <state>: <the readable text of its error
  code>", from `info.resolver`, [nodes](nodes.md) §6.11.5), "Opt-out list not applied (<error>)" (`info.optOut.state
  === 'failed'`) and "Opt-out list stale (<error>)" (`applied` with an error, [nodes](nodes.md) §9.4; the readable
  error text from `nodeOptOutErrorText`). A missing report is shown on the node page and the Enforcement tab (§5.27),
  not in the table. The capacity tooltip names the admin worker limit when one is set.
- Navbar "Add node" → `NodeFormModal` (name slug, pool default `shared`, labels `KeyValueEditor` ≤ 32, the optional
  admin worker limit "Admin worker limit", whose help says "Persistent cap: the node's capacity is the smaller of this
  and the daemon's max workers. Empty = no limit.") → `createNode` → `SecretRevealModal` showing the token **once**
  with copy, the `docker run` command and the compose snippet from `join` (each in a `CodeBlock` with copy), and the
  warning "This token is shown only now. A node sees everything about the scans placed on it; add only machines you
  trust like the master." The snippets always name the public URL; through the tunnel the checklist of `NodeJoinModal`
  adds "Nodes connect to <publicUrl>, never through the tunnel URL."
- Row actions (aria "Node actions", the items of `nodeActionItems` in `utils/nodes.ts`, which the canvas's cards share
  without Edit; the page handles both): Edit (`NodeFormModal` + cordon switch → `updateNode`), Show join
  command (`getNodeJoin`, token placeholder `${SCANTOR_NODE_TOKEN}`), Rotate token (`ConfirmModal` →
  `rotateNodeToken` → `SecretRevealModal`), Revoke token (`ConfirmModal`, "Its workers are rescheduled" →
  `revokeNodeToken`), Delete (`ConfirmModal` → `deleteNode`). Rotate, revoke and delete are disabled for
  the built-in node; its menu explains why in a label above them ("The built-in node's token is derived from
  SCANTOR_SECRET"). The actions button's tooltip is its name, "Node actions for <name>" (§11 rule 1).
- Node detail: info `dl` (all `info` fields, `networkIsolated` as "Worker network" or, on the built-in node, "Test-run
  network": isolated, not isolated or – for daemons that do not report it; "Admin worker limit" is the admin worker
  limit ("none" when unset), "Reported max workers" `info.maxWorkers`; instance version and start, lease; "Opt-out
  list": a `StatusBadge` of kind `nodeOptOut` with the revision, the IPv4, IPv6 and domain counts, the networks the
  table covers and the error, or `NODE_OPT_OUT_MISSING_TEXT` without a report: "Opt-out enforcement not reported yet:
  the daemon has not learnt the list since it started, or it is older than opt-out enforcement and needs an upgrade"),
  workers on the node (`listNodeWorkers`: scan link, role, state, processes, restarts), node events
  (`listNodeEvents`). The "Opt-out list" row adds "Node resolver refuses <n> opted-out domains" (with "· <m> queries
  refused") while `info.resolver.stats.optOutDomains > 0`.
- Node detail, "Node metrics" card (`NodeMetricsCard`, from `Node.metrics` and `getNodeMetrics`, [nodes](nodes.md)
  §6.13): a region (`section` named by its `h2` "Node metrics", test id `node-metrics`) with "Metrics helper" and its
  state badge (status kind `metricsHelper`), "Sampled <relative time>" and the select "Metrics window" ("Last 15
  minutes", "Last hour" (the default), "Last 6 hours", "Last 24 hours"). Eight charts: CPU (usage; cores, user,
  system, iowait, steal), Load (1 min; 5 and 15 min, on <cores>), Memory (usage; used of total, swap), Disk (usage of
  Docker's storage filesystem; free of total), Network (received, sent; two lines with a legend), Active workers (of
  the capacity), Workers CPU and Workers memory (what the node's worker containers use, of the node's cores and
  memory). Each shows its current value (ratios colored from 75 % and 90 %, status kind `usage`), its facts, its peak
  in the window and a `MetricSparkline` on the window's time grid (one slot per `stepMs` up to now, so a step without a
  sample is a gap), "−<window>" and "now" under it, whose accessible name carries the window and the current value
  ("CPU usage over the last hour, now 25.0 %"). Below: the host's network interfaces with their rates (the
  default-route ones marked), "<n> points, one per <step>", and a failed read in red. A metrics helper that is not
  ready adds the line of the node canvas. "Not reported by the node's daemon." without node metrics.
- Node detail, "Node resolver" card (`NodeResolverCard`, from `info.resolver`, [nodes](nodes.md) §6.11.5): a region
  (`section` named by its `h2` "Node resolver", test id `node-resolver`) with the state badge (status kind
  `resolver`, §10), mode ("· kept for existing workers" while a disabled resolver still serves workers), address
  (the gateway, – without one), the readable text of the error code with its `detail` in parentheses, "Upstream
  check" ("servers answer" or "no server answers") and "IPv6" ("used" or "not used"), both "unknown" (muted) while
  the report cannot know them (`stats` null, state `starting`, or `disabled` without a kept resolver), "State
  since" (`since`), the spec hash (12 hex digits, the whole hash as its title), and the stats rows Queries, Cache
  hits (a percentage, the counts in its title), Lookups, Failures, In flight, Queries per second and Conntrack usage
  (highlighted from 80 %, "unknown" without a value); "Not reported by the node's daemon." without a report.
- Node detail, "Daemon configuration" section (from `getNode`'s `daemonConfig`, [nodes](nodes.md) §6.12): the note
  "Overrides last until the daemon restarts. The admin worker limit is separate and persistent.", then "Reported
  <relative time>" and, when overrides exist, "· overrides changed <relative `overriddenAt`> by <`IdChip` of
  `overriddenBy`>" (test id `daemon-overrides-by`, copy label "Copy id of admin <id>"); an info alert "Overrides
  pending" with both revisions while `pending` is true; an error alert "The daemon rejected overrides" listing each
  `rejected` reason with its setting's label; a warning alert "Configuration warnings" with the daemon's
  `warnings`; and `NodeDaemonConfigTable`, a table Setting | Value | Source with every value (`dns.*` included; the
  environment variable name in mono under the setting; byte sizes and durations formatted; a pending or rejected
  override noted under the value; the source as a badge, status kind `daemonConfigSource`, §10). Without a
  configuration it says "The node has not reported a valid daemon configuration (an old daemon or an invalid
  report)."
- "Edit overrides" opens `NodeDaemonOverridesModal` ("Daemon overrides of <name>"): the groups Workers, Daemon and
  Node resolver, each with a short description, and one field for every overridable key with its environment variable
  as the hint. A key outside the daemon's `overrides` allow-list stays visible but disabled, with the help "Not
  allowed on this node (SCANTOR_NODE_OVERRIDES)." Each field is prefilled with its override, or else its reported
  value (a max workers value of 0 starts at the reported max workers). Counts use `NumberInput` with the override
  bounds, the resolver mode and the log level are `USelect`s, byte sizes and durations are text in the variable's
  syntax, and the server and domain lists take one entry per line; the upstream and root server help says that private
  and special-purpose servers can only be set in `SCANTOR_NODE_DNS_UPSTREAMS` and `SCANTOR_NODE_DNS_ROOT_SERVERS`. An
  emptied root server or local domain list is sent as `[]`, which is an override (the IANA root servers; no local
  domains), not a removal; an emptied upstream list and an emptied or unparsable count, byte size or duration are
  field errors, and so is every entry the request schema refuses ("<entry>: <message>", [api](api.md) §4.17). An
  overridden key shows an icon button "Remove override of <setting>" (then "Keep override of <setting>"), which
  disables the field and sends the key as `null`. Only keys whose parsed value changed are sent →
  `updateNodeDaemonOverrides`, with a toast "Daemon overrides of <name> saved" and the API's errors inline
  (`notReported`: "The node has not reported a valid daemon configuration (an old daemon or an invalid report). A
  daemon that is still connecting reports it shortly."; `notAllowed` names the settings).
- "Reset overrides" (`ConfirmModal` "Reset the daemon overrides of <name>") → `deleteNodeDaemonOverrides`, with a
  toast "Daemon overrides of <name> reset". Both buttons are disabled with a tooltip that names the reason: the
  token is revoked ("The node's token is revoked"), no daemon instance holds the lease ("No daemon instance holds
  the lease of this node"); "Edit overrides" also without a daemon configuration ("The node has not reported a
  valid daemon configuration (an old daemon or an invalid report)") or when the daemon allows no key ("The node's
  daemon accepts no overrides (SCANTOR_NODE_OVERRIDES)"), "Reset overrides" when a reported configuration has no
  overrides ("No daemon overrides are set"). Reset stays enabled without a daemon configuration, because the
  idempotent DELETE needs none and removes overrides an invalid report hides.

### 5.16 Users (`/admin/users`)

- `UserTable` from `listUsers` (search `q`): name, email, role badge (`admin` warning / `user` neutral
  soft), banned badge with reason, `canRunPrivileged`, `maxWorkers` (0 = unlimited), "Personal usage" (active
  workers, tasks, scans of the user's personal space; group resources count for their group), created. The
  caller's row says "(you)".
- Navbar "New user" → `UserFormModal` (`createUserBody`: email, name, password optional ≥ 8, role,
  `canRunPrivileged`, `maxWorkers`) → `createUser`. Both apply to the user's personal space (groups have their
  own, §5.25), which the help texts say. An empty worker limit gives the user the instance
  default (`SCANTOR_USER_MAX_WORKERS`); `updateUser` has no reset to it, so when editing, an emptied worker
  limit keeps the stored one, and the field's help says which applies.
- Row actions: Edit (`updateUser`), Set password (`setUserPassword`), Ban (`BanUserModal`: reason, "Also
  cancel all their scans" **checked by default**, with the hint "Unchecked, their running scans continue
  until they end" ([auth](auth.md) §5.7) → `banUser {reason, cancelScans}`), Unban (`unbanUser`), Delete (`ConfirmModal`
  typing the email, whose text says that the user is removed from every group, that the personal space (tasks,
  scripts, scans, results, uploads, credentials) and the keys are deleted, and that resources the user created in a
  group stay with the group → `deleteUser` → 202; the row shows the `userPurge` job progress via `getJob`; a job
  that fails or is cancelled shows a toast, unlocks the row so the deletion can be retried, and reloads
  the user with `getUser`). Demote,
  set password and delete are disabled on the caller's own row.

### 5.17 Account (`/account`)

Sections (`XxxSection`, each with its own loading, error and success state, loaded with
`Promise.allSettled` so one failure does not blank the page):

| Section | Content and operations |
|---|---|
| Profile | name → `updateAccount`; email → better-auth `changeEmail`; role and limits read-only (`canRunPrivileged`, `maxWorkers`, both marked "(personal space)") from `getAccount`; "Groups": `Account.groups` as group badges (tooltip: the description or the member count from `listGroups`), or "none; admins add you to groups" |
| Password | with a password: change (`changePassword {currentPassword, newPassword, revokeOtherSessions}`); without: set (`setAccountPassword`); "Remove password" (two-step, only when `passkeyCount > 0`) → `removeAccountPassword`; `409 lastCredential` inline |
| Passkeys | shown when `passkeysEnabled`: list (`passkey.listUserPasskeys`: name, added, device type), rename (`updatePasskey`), remove (two-step, disabled for the last credential), add (`passkey.addPasskey {name}`, placeholder "e.g. MacBook Touch ID") |
| Sessions | `list-sessions` (device/user agent, IP, created, current marker), "Sign out other sessions" (`revoke-session` once per other session: `revoke-sessions` would also end the current one). better-auth lists sessions only for a session signed in within the last 24 h; older sessions see a hint to sign in again |
| Notifications | ntfy push notifications (`getNotificationSettings`): "Push notifications are disabled on this instance." when `available` is false; otherwise the instance's server as a link, "Send push notifications" (switch), the topic with "Generate" (a random `scantor-<20 characters>` topic, because a topic name is its only protection on a public server), the access token (password field, empty after every save; "A token is stored. Enter a new one to replace it." and "Remove the stored token" when `tokenSet`), "Notify me about" (the trigger catalog of `shared/utils/notifications.ts`, admin-only triggers only for admins) → `updateNotificationSettings` ("Saved"; "Enter a topic to turn notifications on" client-side); the subscription URL `<server>/<topic>`; "Send test notification" (disabled without a saved topic) → `testNotification` ("Test notification sent"); a failed `lastDelivery` as "The last notification could not be delivered" |
| Editor | shown when `features.editor` (never through the tunnel): editor state (`getEditor`), the mounted group workspaces (`groups`), "Stop editor" (`stopEditor`); while `restartRequired`, the alert "Your groups changed" with "Open editor" (the editor page restarts it, §5.10) |

### 5.18 CLI & MCP access (`/account/access`)

- **API keys** (`ApiKeysSection`): table from `listApiKeys?configId=default` (name, prefix `start`,
  created, expires, last used, enabled); "Create key" (`createApiKeyBody`: name 1–32, expires in days
  1–365, default 90) → `createApiKey` → `SecretRevealModal` with the key shown once and three snippets
  filled with it and the instance URL:

  ```sh
  export SCANTOR_URL=https://scantor.example.com
  export SCANTOR_TOKEN=sk_scantor_…
  ```

  ```sh
  alias scantor='docker run --rm -i --init -u "$(id -u):$(id -g)" --group-add "$([ "$(uname -s)" = Linux ] && stat -L -c %g /var/run/docker.sock || echo 0)" -e HOME=/tmp -v "$PWD:$PWD" -w "$PWD" -v /var/run/docker.sock:/var/run/docker.sock --add-host host.docker.internal:host-gateway -e SCANTOR_URL -e SCANTOR_TOKEN -e SCANTOR_CA_CERT -e SCANTOR_IMAGE_PREFIX=<prefix> -e SCANTOR_IMAGE_TAG=<tag> <cliImage>'
  ```

  ```sh
  claude mcp add --transport http scantor <mcpUrl> --header "Authorization: Bearer sk_scantor_…"
  ```

  (the MCP snippet only when `mcpUrl` is not null). The instance URL is the origin the page was loaded from
  (`originUrl` of `useInstance`: the tunnel URL through the tunnel, otherwise the public URL), as is `mcpUrl`;
  through the tunnel a hint (`data-testid="tunnel-cli-hint"`) adds that file, export and bundle downloads, the
  test-run files of `scantor dev run --remote` included, need the public URL as `SCANTOR_URL`. The alias mirrors the docker shim (`app/utils/cli-alias.ts`,
  [architecture](architecture.md) §4.2): it runs as the invoking user with the Docker socket's group and
  `HOME=/tmp`, so `scantor init` and `.scantor/out/` files stay the user's, and it passes `<prefix>` and
  `<tag>` of `cliImage` (`<prefix>scantor:<tag>`) as `SCANTOR_IMAGE_PREFIX`/`SCANTOR_IMAGE_TAG`, so the CLI
  builds on the base images of the deployment, also for builds from `main`, whose version string names no
  published tag. Unlike the shim it always uses the host gateway, so a `localhost` `SCANTOR_URL` on a Linux
  Docker Engine needs `scantor.sh`. Then a pointer to the docker shim `scantor.sh` and
  native binary download links, only when `version` is a release version: the release assets
  `https://github.com/lonetis/scantor/releases/download/v<version>/<asset>` with `<asset>` one of
  `scantor-darwin-arm64`, `scantor-darwin-amd64`, `scantor-linux-amd64`, `scantor-linux-arm64`,
  `scantor.sh` (the shim, its default tag set to the release) and `SHA256SUMS` ([development](development.md)
  §14). Delete is two-step → `deleteApiKey`. Editor keys
  (`configId=editor`) appear in a read-only "Managed by the editor" row.
- **MCP** (`McpAccessSection`, [mcp](mcp.md) §3.8): when `mcpUrl` is null, "MCP is disabled on this
  instance". Otherwise `mcpUrl` with copy and, when `features.mcpOAuth`, the OAuth command
  `claude mcp add --transport http scantor <mcpUrl>`, a generic client snippet
  `{"mcpServers": {"scantor": {"type": "http", "url": "<mcpUrl>"}}}` and a note that the access level is
  chosen on the consent screen. When `features.mcpOAuth` is false, only the API-key form
  (`--header "Authorization: Bearer $SCANTOR_TOKEN"`) is shown, with the note "OAuth for MCP clients needs
  an https public URL; use an API key instead." `mcpUrl` and `features.mcpOAuth` describe the page's origin, so
  through the tunnel they are the tunnel's. On the public origin of an instance with a tunnel URL, a second row
  "Endpoint through the tunnel URL" shows `<tunnelUrl>/mcp` with copy (`data-testid="mcp-tunnel-url"`) and the note
  "For MCP clients that reach the master only through its Cloudflare Tunnel, such as claude.ai (add it as a custom
  connector). OAuth works at this URL." The tunnel URL is always https, so that holds whenever the row shows; without
  OAuth on the public URL the API-key note then reads "OAuth at the public URL needs https: use an API key here, or
  connect with OAuth through the tunnel URL above." instead.
- **Authorized apps** (`OAuthAppsSection`): `listOAuthApps` (name, URI, scopes, authorized at) with
  two-step "Revoke" → `revokeOAuthApp`.

### 5.19 Git credentials (`/account/credentials`)

The page shows the credentials of one space at a time, because a git task uses only credentials of its own space:
a toolbar `GroupFilter` with "Personal" and the caller's groups only (`?group=<id>`, which the address bar follows;
hidden for a user without groups) and the caption "Credentials of <space>". `CredentialsTable` from
`listCredentials?group=<id>`: name (with "by <creator>" for a group credential), host, username, token
`••••<last4>`, last used, created.
"New credential" → `CredentialFormModal` (`GroupSelect` "Group", default the space shown; `kind: gitToken`, name ≤
64, host `host[:port]`, username default `x-access-token`, token as password input) → `createCredential` (a
credential created into another space switches the view to that space; `409 alreadyExists` names the space); Edit
(token optional: empty keeps it, but required once the host differs from the stored one, since a token is bound to
its host) → `updateCredential`; "Move credential <name>" (row button) → `MoveModal` (§5.25) → `moveCredential`, after
which the row leaves the list; Delete two-step → `deleteCredential`. Help text explains which host the token is sent
to (exact host match), that tokens are never shown again, and that a group credential is usable by every member for
the group's git tasks while its token stays write-only for them too.

### 5.20 Admin tools (`/admin/tools`)

- Tool cards from `getInstanceInfo.adminTools`: RabbitMQ management, mongo-express,
  RustFS console, Traefik dashboard. With Traefik (`adminTools.enabled`), "Open" navigates (new tab) to
  `/api/tools/session?target=<target>`, which sets the `scantor_tools` cookie and redirects. A browser that
  opens a tool host directly without a valid cookie is redirected by forwardAuth to the same route
  ([auth](auth.md) §11). Without Traefik (`url` null), cards show the bind-address hint ("Bound to
  SCANTOR_ADMIN_BIND_ADDRESS; use an SSH tunnel") and no button.
- Through the tunnel (`origin === 'tunnel'`) the page and its sidebar entry stay available, but an alert
  "Infrastructure tools are not served through the tunnel URL" (`data-testid="tunnel-tools-alert"`) with a link
  to `<publicUrl>/admin/tools` (new tab) replaces the tool cards and the cookie note: the tool hosts are not
  served through the tunnel URL, and `/api/tools/*` answers 404 there. The links, health and jobs below work on both origins.
- Links: API reference (`/api/docs`), OpenAPI document (`/api/docs/openapi.json`), metrics
  (`/api/metrics`, Prometheus text).
- Health: `getHealth` components and alarms.
- Jobs: `listJobs` (all users; filters kind and state; failed jobs first): kind, subject, state, progress,
  attempts, error, created, finished.

### 5.21 Scripts list (`/scripts`)

- `ScriptTable` over `useCursorList(listScripts)` with search (`q`, debounced, aria "Search scripts") and
  `GroupFilter` (§5.25; `?group=`, which the address bar follows); columns name (link), group (`GroupBadge`),
  language, source, latest run (state badge), "Created by" (for admins, and whenever a row is a group script),
  updated. Empty state "Create your first script" → `/scripts/new`. Navbar: "New script".

### 5.22 New script (`/scripts/new`)

- A form with name (slug rules of `shared/utils/slug.ts`, the reserved names refused inline), description and
  `GroupSelect` (§5.25; Personal by default, `?group=<id>` preselects) → "Create script" → `createScript` with
  `group` → `/scripts/:id?created=1` (the overview then points at the editor and the runs tab). `409 alreadyExists`
  renders inline at the name and names the space. A `CodeBlock` shows how to upload a script with the CLI (with
  `--group <name>` while a group is chosen). The intro says that a script reads the scans of its own space.

### 5.23 Script detail (`/scripts/:scriptId`)

- **Header**: name, group badge of a group script, id chip, language, description; navbar actions "Open in editor"
  (`/editor?script=<name>`, plus `&group=<group name>` for a group script), "Run script" (switches to the runs
  tab), "Download script" (`downloadScriptWorkspace`), "Move script" (`MoveModal`, §5.25 → `moveScript`), "Delete
  script" (`ConfirmModal`, type the script name → `deleteScript` → `/scripts` + toast; the job continues
  server-side).
- Tabs (`?tab=`, aria "Script tabs"): `overview` (default), `files`, `runs`.
- **Overview**: folder status (files, bytes, pack hash with copy), "Group" (`GroupBadge`) and "Created <time> by
  <creator>", the described config and result schemas
  (`SchemaTable`, marked stale when `describe.packSha256 ≠ workspace.packSha256`), the `recentRuns` with state and
  progress ("Open runs").
- **Files**: `FilesBrowser` (the generic part of `TaskFilesBrowser`, which is now a thin wrapper around it) with
  `listScriptFiles` / `readScriptFile` and an editor link; read-only like the task files (§15 decision 10).
- **Runs**: `ScriptRunForm` beside `ScriptRunsTable` ("Script run history", `listScriptRuns`, newest first, Load
  more). The form: `ScriptScanPicker` (multi-select of the scans of the script's space through
  `listScans?q=…&group=<id>` for a group script or `&userId=<ownerId>` for a personal one, never the script's
  creator, who may be another member; prefilled from `?scan=<id>[,…]`, where scans of another space are dropped
  and reported as not found; at most 20), config through `SchemaForm` when `describe.packSha256 ===
  workspace.packSha256`, otherwise a JSON editor; `ScriptSecretsField` (name/value rows, "Add secret", values masked
  with "Show value of <NAME>", "Remove <NAME>"; never stored); settings timeout (s), CPUs, memory (MiB) and sample
  limit; buttons "Try on 100 analyses" (`settings.limit: 100`) and "Run on all" → `startScriptRun` → the run page.
  Server issues map onto the fields (§6.4); `422 configInvalid` onto the config.

### 5.24 Script run (`/scripts/:scriptId/runs/:runId`)

- **Header**: state badge, group badge of a group script's run, run id chip, scans used (links to the scans), source
  (pack hash, "Download source" → `getScriptRunSourceDownload?redirect=true`), restarted from (link), "created <time>
  by <starter>", started, finished, duration; "Back to the script".
- **Actions**: "Cancel script run" (active runs, `ConfirmModal` → `cancelScriptRun`), "Run again" (every state;
  `ScriptRunRestartModal` with config and sample limit, sent only when changed; `limit` null removes it →
  `restartScriptRun`), "Resume" (terminal runs with a checkpoint → `restartScriptRun {resume: true}`). The server
  reuses a run's secrets only for the user who started it, so for anyone else (another member, an admin) the modal
  lists the secret names and asks for every value again (`ScriptSecretsField`, sent as `secrets`); its submit button
  stays disabled while one is missing.
- **Progress** (`data-testid="script-run-progress"`): `UProgress` of `done/total` with the message.
- **Outcome**: `BuildErrors` for `errors[]`; an error panel (`script-run-error`) with type, message and a stack trace
  ("Copy stack trace"); the result as `JsonView` (`script-run-result`); outputs (`script-run-outputs`) as download
  links that navigate to `getScriptRunOutputDownload?redirect=true`. Both redirect to presigned S3 URLs, so
  without `features.downloads` (through the tunnel) the source and output links are disabled with a tooltip.
- **Log** (`script-run-log`): `LogView` fed by `useScriptRunLog`, which reads `getScriptRunLogs` with `afterLine`
  and `limit=1000` every 2 s until `complete`, keeps the last 5000 lines (a longer log starts at `log.lines − 5000`),
  labels the streams `build`, `stdout`, `stderr`, `system`, and shows `script-run-dropped-lines` when
  `log.droppedLines > 0` or the line numbers jump.

The scan detail navbar (§5.13) has "Run script" (hidden while the scan is `deleting`/`deleted`): `RunScriptModal`
searches the scripts of the scan's space (`listScripts?group=<id>` for a group scan, `?userId=<ownerId>` for a
personal one), because a script run reads only scans of the script's own space, and navigates to
`/scripts/:id?tab=runs&scan=<scanId>`. Its empty state links to `/scripts/new?group=<id>` for a group scan.

### 5.25 Groups and moves (`/admin/groups`, `/admin/groups/:groupId`)

Every task, script, scan, upload and credential lives in a space: the personal space of one user or the space of a
group, whose members share it ([architecture](architecture.md) §2). The UI shows the space of every resource, lets
the caller choose it when creating or moving one, and gives admins two pages to manage groups. The groups the caller
can choose come from the singleton `useGroups()` (§7): the caller's groups (admins: every group), without groups
being deleted. Membership is never cached with the account.

- **Badges and creators.** `GroupBadge` on rows and detail headers (tasks, scripts, scans, script runs, revisions,
  the revision picker, the overview cards): the group's name (`i-lucide-group`, mono) linking to the list of that
  kind filtered to the group, or an outlined "personal" (for admins "personal · <owner email>" on another user's
  resource). The creator of a resource (`userId`) shows as "Created by" or "by <creator>" for admins and for group
  resources: "you", a member's name (members read their group's member names with `getGroup`), the email for admins
  (`getUser`), or the short id of a former member (`useUserLabels`, one request per user or group and page load).
- **Group filter** (`GroupFilter`, `USelectMenu`, aria "Filter by group") on `/tasks`, `/scripts` and `/scans`:
  "All spaces" (no selector: every space the caller can access; admins see everything), "Only mine" (admins only:
  `mine=true`, the admin's personal space and groups), "Personal" (`userId` = the caller) and one entry per group
  (`group=<id>`; a search input from 8 groups). `?group=` (a keyword, a group id or a group name) wins over a
  remembered value. Once the groups are loaded, a group the caller left (or "Only mine" for a non-admin) falls back
  to "All spaces"; before that, a remembered group id is not sent, so a stale value never answers 404. Hidden for a
  non-admin without groups. On `/account/credentials` it offers only "Personal" and the groups (one space at a time).
- **Group select** (`GroupSelect`, field "Group", aria-label = its label) on the new-task wizard, `/scripts/new`, the
  new-scan form and the credential create modal: "Personal" (the caller's personal space, sent as `group: null`) and
  the caller's groups with their member counts (admins: every group); `?group=<id>` preselects it. Hidden when there
  is nothing to choose. A `409 alreadyExists` of a create names the space ("… already exists in team-a.").
- **Move** (`MoveModal`, title "Move <kind> <name>"): on the task and script detail pages ("Move task", "Move
  script"), in the scan controls ("Move scan") and the scan row menu ("Move"), and on every credential row ("Move
  credential <name>"). The description says per kind what moves along and who loses access (`moveNotice` in
  `utils/groups.ts`): a task folder moves with its revisions, test runs and bundles, a script folder with its runs,
  a scan with its analyses, workers, exports and events; the scans of a task and the task of a scan keep their
  spaces; members of the current space lose access, and open editors show a moved folder after a restart. A
  credential moves only while no task of another space uses it. "Move to" is a `GroupSelect` whose current space is
  marked "(current)" and disabled, and the confirm button "Move <kind>" stays disabled while the target is the
  current space → `moveTask`, `moveScript`, `moveScan` or `moveCredential` with `{group}` (always by id). Errors
  stay inline: `409 alreadyExists` reads "A <kind> named <name> already exists in <target>." followed by the
  server's message, `404` "… was deleted, or you lost access", anything else (`invalidState` while a script run
  uses the script or scan, `privilegedNotAllowed`, `payloadTooLarge`) the server's message. Success: the toast
  "<Kind> <name> moved to <target>". A caller without groups is told that there is no other space. Uploads move
  only through the CLI or the API (`moveUpload`).
- **Groups list** (`/admin/groups`, admins): search by name prefix (`listGroups?q=`, the text reduced to
  `[a-z0-9-]`, aria "Search groups"); `GroupTable` (aria "Groups") with name (link, mono) and description, members,
  state ("deleting" while the group is marked for deletion), created, and the row menu "Group actions for <name>"
  with Open and Delete. For a group marked for deletion, Open, the name link and row selection stay enabled, and
  Delete becomes "Resume deletion" (confirm "Resume deleting group <name>", no name to type): `deleteGroup` answers
  with the running deletion, resumes one whose request stopped before its job started, or clears the mark with 409
  `groupInUse` while the group still holds resources. On an error for a marked group the list refreshes, so a
  cleared mark shows as active again. "New group" opens `GroupFormModal` (title
  "New group"): name (task-name rules; it never changes, because it is part of qualified names and editor paths;
  `409 alreadyExists` "A group with this name already exists."), description, "Can run privileged tasks" and
  "Worker limit" (empty = the instance default, 0 = unlimited) → "Create group" (`createGroup`) → the group page
  opens to add members. Delete asks to type the name → `deleteGroup` (202, the row shows "deleting"); `409
  groupInUse` shows the toast "Group <name> still holds resources" with the counts of `details` ("2 tasks, 1 scan
  must be moved or deleted first.") and the action "Open group".
- **Group page** (`/admin/groups/:groupId`, admins): navbar with "Back to groups", the name, its id chip and the
  member count, "Refresh" and "Delete group". A Settings card (description, "Can run privileged tasks", "Worker
  limit" with 0 = unlimited; "Save group" sends only the changed fields → `updateGroup`; a poll never overwrites what
  the admin types); a Resources card with the counts of `usage`, where tasks, scripts, scans and credentials link to
  their lists filtered to the group (uploads have no list); Members: "Add member" through `UserPicker` (aria "User
  to add", a `listUsers?q=` search by name or email, debounced 300 ms, current members left out) →
  `addGroupMember`, and `GroupMembersTable` (aria "Members of <group>") with a two-step "Remove <email> from
  <group>" → `removeGroupMember`. The page explains that a removed member loses access at once and an editor that
  mounts the group stops, that resources a member created stay with the group, and that new members see the group
  in their editor after a restart. "Delete group" is disabled while the group holds resources (tooltip "Move or
  delete the group's resources first"); otherwise `ConfirmModal` (type the name) → `deleteGroup` → the list. A
  group marked for deletion (`group.deleting`, which only admins get) shows the warning "This group is being
  deleted"; the settings, "Save group", the user picker, "Add member" and the members' Remove buttons are disabled
  (the server answers 404 for them), and "Delete group" becomes "Resume deletion" without the in-use guard. A group
  that does not exist shows "Group not found" with "It does not exist."

### 5.26 Disclaimer page (`/admin/disclaimer`)

The admin view of the master's public disclaimer page ([architecture](architecture.md) §11.11, [api](api.md) §4.24).
`definePageMeta({ admin: true })`, title "Disclaimer page · scantor". The page is never polled: `useDisclaimer` loads
`getDisclaimer` on mount and on "Refresh" only, because a poll could not merge with what the admin types.

- **Navbar**: "Refresh", "Open disclaimer page" (only while `url` is set; `safeHttpUrl`, new tab,
  `rel="noopener noreferrer"`) and "Save disclaimer page" (primary, disabled unless the form differs from the loaded
  page).
- **State card** (`data-testid="disclaimer-state"`): the URL, or the info alert "SCANTOR_DISCLAIMER_URL is not set: the
  page is not served"; a `published` badge; "Opt-out form active" or "inactive" with the reason (no
  `{{optOutForm}}`, or the page is not published); "updated <RelativeTime> by <IdChip>".
- **Editor card**: `USwitch` "Enabled" (aria-label "Enable the disclaimer page"), `USelect` "Format" (Markdown, HTML),
  `UInput` "Title" (maxlength 200, hint "used by the Markdown layout"), `UTextarea` "Content" (`font-mono text-xs`,
  `spellcheck=false`, `autoresize`, a byte counter "<n> of 128 KiB" from `utf8Length`), the placeholder list with a
  `CopyButton` per placeholder ("Copy {{optOutForm}}", "Copy {{disclaimerUrl}}", "Copy {{visitorIp}}") and "Insert
  example", which fills an empty content with `DISCLAIMER_EXAMPLE_MARKDOWN` (`shared/utils/disclaimer.ts`) and is
  disabled while the content is not empty.
- **Tabs** `UTabs` "Edit" / "Preview" (`:content="false"`, `?tab=edit|preview`). The Preview tab renders
  `DisclaimerPreview`: `POST /api/disclaimer/preview` with the unsaved format, title and content when the tab opens and
  500 ms after each edit, shown as `<iframe sandbox="" :srcdoc="html" title="Disclaimer preview"
  data-testid="disclaimer-preview">` (§13).
- **Saving**: the form is filled once per load (the `settingsFor` pattern of the group page); "Save disclaimer page"
  sends only the changed fields plus the loaded `revision` (`updateDisclaimer`, `toast: false`). A 409 `invalidState`
  shows the inline alert "Changed by another admin" with a "Reload" button, other errors an inline alert; success
  shows the toast "Disclaimer page saved" and takes over the returned page. Saving with the form inactive is allowed;
  the state card says why.
- The page renders no admin HTML in its own document (no `v-html`) and installs no `beforeunload` guard.

### 5.27 Opt-outs (`/admin/opt-outs`)

The opt-out requests of the disclaimer page, the opt-out list and its enforcement on the nodes
([architecture](architecture.md) §11.11, [api](api.md) §4.25). `definePageMeta({ admin: true })`, title "Opt-outs ·
scantor"; `UTabs` (aria-label "Opt-out tabs") `requests` (default), `list` and `enforcement` in `?tab=`. Everything a
visitor wrote (targets, name, email, message, user agent) is untrusted: it is rendered as text only (`stripEscapes`),
never linkified (§13). Mutations of `useOptOutActions` use `toast: false` and throw `ApiError` for inline errors.

- **Requests tab**: toolbar `USelect` "Filter by state" (Pending, the default; Approved; Rejected; Any) and `UInput`
  "Search opt-out requests" (`q`, debounced). `OptOutRequestTable` (aria-label "Opt-out requests", `get-row-id`):
  targets (kind chip and mono value, the first three, then "+n more"), contact (email, else name), message
  (truncated), client block (mono), submitted (`RelativeTime`), state (`StatusBadge` kind `optOutRequest`), decided.
  The row menu "Opt-out request actions for <first target>": "View opt-out request" (`OptOutRequestModal`), "Approve
  opt-out request" and "Reject opt-out request" (pending only), "Delete opt-out request" (`ConfirmModal`, color
  error, "Deletes the request and the submitter's data; opt-outs it created stay."), and for pending requests "Delete
  pending requests from <clientBlock>" (`ConfirmModal`, color error, with the count of that block's pending requests
  from `listOptOutRequests?state=pending&clientBlock=`) → `deleteOptOutRequests`. Polled every 30 s.
- **`OptOutRequestModal`** (`data-testid="opt-out-request"`; opened by the row action and by
  `?tab=requests&request=<optOutRequestId>`, which loads `getOptOutRequest`): every field read-only (state, the
  targets with their previews: addresses, prefix count, IPv4 count or "IPv6 range", the CNAME chain,
  "covers master host <host>", an error; name, email, message, client IP, client network and block, user agent,
  created, decided by and at, the decision note, the linked opt-outs from the request's `optOuts` as "<kind> <value>"
  links to the list tab searched for the value (`optOutListLocation`: `?tab=list&q=<value>`, so the dialog closes once
  the route lands; an id missing from `optOuts` shows as "<short id> (removed)", `linkedOptOuts`), plus "Approve
  opt-out request" and "Reject opt-out request" while pending. It shows the row it was opened from until the fresh
  copy arrives, but not after a 404 (`useOptOutRequest` `notFound`, `shownOptOutRequest`): then it says "Opt-out
  request not found", offers no action and emits `missing`, and the page drops the row and refreshes the counts.
- **`OptOutApproveModal`**: opens with the row's copy and reads the request again (`getOptOutRequest`): the fresh
  previews replace the old ones and a switch the admin has not changed takes the fresh default
  (`rebaseApproveChoices`; changed switches and the checkboxes stay). A request that is gone (404, emits `missing`)
  or decided meanwhile cannot be approved and the dialog says so. One `UCheckbox` per target (checked; label "<kind> <value>"), for domains a `USwitch`
  "Block the addresses of <value>" (on, but off when the preview has a CNAME chain that leaves the domain, with the
  hint "The domain is an alias of <last target>; blocking its addresses may block other sites"), the preview line
  (domain addresses, "<n> prefixes · <ipv4Addresses> IPv4 addresses" for an AS number, "<n> addresses" or "IPv6
  range" for ranges, "failed: <error>", "covers master host <host>" as an error line), the warnings of
  `coverageWarnings` when the selection needs confirmation ("This covers <n> IPv4 addresses", "This includes an IPv6
  range shorter than /32", "AS numbers cover every prefix their operator announces", [api](api.md) §4.25) and
  `UTextarea` "Note" (≤ 1000). "Approve opt-out request" (`approveRequestBody`) states each domain's `blockAddresses`
  always, so the server stores what the dialog shows; `targets` is left out only when every target is selected and
  none is a domain; `confirm: true` when a warning was shown. The warnings come from the shared
  `optOutCoverageOf`/`needsOptOutConfirmation` (`shared/utils/opt-out-targets.ts`), so they appear exactly when the
  server asks for a confirmation. Server issues (`targets.<i>.value`) appear under their target.
- **`OptOutRejectModal`**: "Note" and "Reject opt-out request".
- **Opt-out list tab**: toolbar `USelect` "Filter by kind" (Any, IP address, CIDR range, Domain, AS number) and
  "Search opt-outs"; the navbar's "Add opt-out" opens `OptOutFormModal` in create mode (`UTextarea`, one target per
  line, parsed with `parseOptOutTargetLines` so invalid lines show as "Line <n>: <message>" before anything is sent;
  the switch "Block resolved addresses" for domains; "Note"; one `createOptOut` per target, with `confirm: true` after
  the same warnings as the approve modal; per-target errors stay in the modal). `OptOutTable` (aria-label "Opt-out
  list", `get-row-id`): kind, value (mono), covers (as the CLI's COVERS column; a domain or AS number whose
  `resolution.changedAt` is set gets the tooltip "addresses changed <relative time>"), resolution (`StatusBadge` kind
  `optOutResolution`, relative time and the error text of `resolution.error` in red; apart from it, in amber,
  `exclusionText(resolution.excluded)`: "excluded by a cap: the blocklist would hold too many prefixes" or "excluded by
  a cap: the blocklist would cover too many addresses"), source (a link "request" to
  `?tab=requests&request=<optOutRequestId>` from `optOutRequestLink`, "request deleted" when `optOutRequestState` is
  null although `optOutRequestId` is set, or "added by <IdChip>"; no read per row), created; the row menu "Edit opt-out" (`OptOutFormModal` in edit mode: address blocking of a
  domain, note) and a two-step "Remove opt-out <value>" button (the `GroupMembersTable` pattern). Polled every 60 s.
- **Export and import** (navbar, every tab): "Export opt-outs" is a `UDropdownMenu` with two link items, "JSON export
  file" and "Text, one value per line": anchors with `download` to `exportOptOuts?format=json|text` (`exportUrl`), a
  navigation, never a fetch (§8), so the server's `Content-Disposition` names the file. "Import opt-outs" opens
  `OptOutImportModal`: `FileDropZone` (`.json`, `.txt`, at most `OPT_OUT_IMPORT_MAX_BYTES`, 16 MiB) or the textarea
  "Targets to import" (disabled while a file is chosen). `readOptOutImport` reads the input like the CLI (JSON when it
  starts with `{` or `[`: an export file, checked for its `format` and `version`, or an array of targets and entries;
  else one target per line, `#` lines and blank lines skipped, repeated targets once) through the shared parser, so
  the status line "Import preview" ("<n> targets: <n> domains, …", `optOutImportSummary`) and the alert "Invalid
  entries" ("Line <n>: <message>", "Entry <n>: <message>", at most 100 shown) appear before anything is sent; a JSON
  entry with another `kind` than its value's, an unknown field or a field of the wrong type is refused like the
  server refuses it. "Block resolved addresses" and "Note" show only with plain targets (lines, strings of a JSON
  array) and apply only to them; the entries of an export file keep theirs (`optOutImportBody`). The warnings of
  `coverageWarnings` over every target ("The import may need a confirmation": the server counts only new targets) come
  first; "Import opt-outs" sends one `importOptOuts` without `confirm`, and a 422 shows the coverage the server counted
  with the checkbox "Confirm the broad selection", which the next send needs (`confirm: true`); a changed input or
  switch starts over. A 400 lists the server's issues under "Nothing was imported", named by their line or entry
  (`optOutImportIssueText`), with "The first <n> of <issueCount> issues" when the server returned only 100. Success
  closes the modal, toasts "Opt-outs imported" with the created, updated and unchanged counts and shows the list tab
  (reloaded).
- **Enforcement tab** (`OptOutEnforcement`, `data-testid="opt-out-enforcement"`, from `getOptOutBlocklist`): revision
  and required revision, the mode ("strict" or "best effort" with a one-line explanation; `gating` reads "placement
  waits for enforcing nodes"), the counts (opt-outs, IPv4 and IPv6 prefixes, IPv4 addresses, domains, excluded),
  `compiledAt`, `refreshedAt`, an error alert for a failed compile, the pending requests, and "Refresh domains and AS
  numbers" (`refreshOptOuts`, then the job through `getJob`, `useOptOutRefreshJob`: the job this tab started until it
  settles, then the blocklist's active `refresh` job, so a later refresh still shows queued and running). The node table (aria-label "Opt-out enforcement
  by node"): node, state (`StatusBadge` kind `nodeOptOut`), an enforcing badge (mode-independent), current, revision,
  IPv4, IPv6, domains, networks and the readable error (`nodeOptOutErrorText`); a node without a report reads
  `NODE_OPT_OUT_MISSING_TEXT` ("Opt-out enforcement not reported yet: …"). The "Check target" form (`UInput` and "Check target" →
  `checkOptOut`) shows "covered" or "not covered" and the matches. Polled every 15 s while the tab is open.

## 6. JSON-Schema form renderer

`SchemaForm` renders a JSON Schema (draft 2020-12, the subset defined in [tasks](tasks.md)) as a form and
falls back to raw JSON wherever the schema leaves the renderable subset. It is used for task config, scan
config and analysis config (scan form, test-run panel, template estimate).

### 6.1 API

```vue
<SchemaForm
  v-model="state.taskConfig"              <!-- object; keys absent = "use default" -->
  :schema="description.schemas.taskConfig"
  name="taskConfig"                       <!-- UFormField name prefix, errors map to "taskConfig.<path>" -->
  :upload-paths="description.uploadPaths.taskConfig"
  :server-issues="issues"                 <!-- configInvalid issues for this config -->
  :upload-space="{ groupId, ownerId }"    <!-- the space whose uploads UploadField lists and creates -->
/>
```

`SchemaForm` is a nested `UForm` (`nested`, `name`) whose `validate` prop runs a `@cfworker/json-schema`
`Validator` (draft `2020-12`, all errors reported; defaults are never filled; `discriminator` is an
annotation it ignores; the server is authoritative) and returns `FormError[]` with dot paths derived from
each error's `instanceLocation` (`#/headers/0` → `taskConfig.headers.0`). Validators are cached per
schema hash. `validate` waits for the next tick (`settledValidator`): the `UForm` validates on "change" and
"blur" in the tick of the edit, before the parent passes the edited value back as `modelValue`, and a
number field commits its text only on blur, so an immediate validation would report the previous value
("is required") until the next one. The validator interprets the schema instead of generating code, so it runs under the
production CSP; ajv, which compiles validators with `new Function`, would need `'unsafe-eval'` (§13).

### 6.2 Widgets

| Schema | Widget |
|---|---|
| `type: object` with `properties` | field group; nested objects render as titled sub-sections (collapsible below depth 1); depth > 4 → JSON fallback |
| `type: object` with `additionalProperties: <primitive schema>` (map) | `KeyValueEditor` (keys validated by `propertyNames` if present) |
| `type: object` with `additionalProperties: true` (open map) | `JsonField` for that object |
| `type: string` | `UInput`; `format` `uri`, `email`, `date` choose the input type; `date-time` stays a text input with an RFC 3339 placeholder (`2024-01-01T12:00:00Z` unless the schema has an example or default), because a `datetime-local` input emits neither seconds nor a zone; `maxLength > 256` → `UTextarea`; `pattern`, `minLength`, `maxLength`, `format` via the validator |
| `type: string` + `writeOnly: true` | password `UInput` with a reveal button (aria "Show value"); never prefilled from server data; no default (describe drops it, [tasks](tasks.md) §6.5) |
| `type: string` (or nullable string) + `"x-scantor": "upload"` | `UploadField` (existing upload or upload a file; "None" for a nullable field) |
| `enum`, or `oneOf`/`anyOf` whose members are all `{const, title?}` | `USelect` with `title` labels; ≤ 4 options and required → radio group |
| discriminated union: `oneOf`/`anyOf` of object branches sharing a property with distinct `const` values ([tasks](tasks.md) §6.4) | `UnionField`: a select over the discriminator values (branch `title` as label), then the selected branch's fields; switching branches keeps only the discriminator |
| `const` | read-only text |
| `readOnly: true` | disabled input; the key is never sent |
| `deprecated: true` | "deprecated" badge next to the label |
| `type: integer` / `number` | `UInputNumber` with `min`/`max` from `minimum`/`maximum`, `step` from `multipleOf` (integers: step 1); exclusive bounds via the validator |
| `type: boolean` | `USwitch` |
| `type: array`, `items` with `enum` | `USelectMenu` multiple |
| `type: array`, `items` primitive | `ArrayField`: rows with add/remove (aria "Add item", "Remove item <n>"); `minItems`, `maxItems`, `uniqueItems` via the validator |
| `type: array`, `items` object | repeated object sub-sections (depth rule applies) |
| `type: [T, "null"]` or `anyOf: [T, {type: "null"}]` | widget for `T` plus a "null" checkbox |
| `$ref` to `#/$defs/…` | resolved inline; recursive references → JSON fallback |
| `default` | shown as placeholder and in the hint ("default: …"); a "Reset" button removes the key |
| `title`, `description`, `examples[0]` | label, hint, placeholder |
| `required` | required marker on the label |

This is the subset of [tasks](tasks.md) §6.4. Anything else (`allOf`, other `oneOf`/`anyOf` unions,
`if`/`then`/`else`, `not`, `patternProperties`, `prefixItems`, `dependentSchemas`, recursive refs, unknown
`type` combinations), for which describe emits a warning, renders `JsonField`: a mono `UTextarea` for that
subtree, parsed on blur and validated with the same validator.

### 6.3 Value semantics

- An untouched optional field is **absent** from the value, so the server's `useDefaults` fills it; the
  UI does not copy defaults into the value.
- Clearing a field removes the key; the "null" checkbox sends `null` explicitly. An optional object, map
  or array without a default whose last value is cleared or removed is removed as well (an empty `{}`
  would still be validated, for example its required properties); with a default, the empty value stays
  (it differs from the default) and "Reset" removes the key.
- "Edit as JSON" (aria "Edit as JSON") switches the whole form to a JSON editor of the current value and
  back; switching back is blocked while the JSON is invalid (inline parse error).
- Analysis configs, results and config values from the API are masked (`"***"`) and are never fed back
  into forms.

### 6.4 Server issues

`422 configInvalid` returns `details.issues: [{path, message}]` with JSON pointers into the request body
(for example `/taskConfig/headers/0`, [api](api.md) §1.7). Each `SchemaForm` takes the issues under its own
`name`, converts the pointer to a dot path (`taskConfig.headers.0`) and shows the message on the matching
field, on the nearest rendered ancestor, or as a form-level alert when no field matches.

## 7. Composables

| Composable | Responsibility |
|---|---|
| `useAuth()` | better-auth client singleton (`passkeyClient`, `oauthProviderClient`), `session`, `user`, `isAdmin`, `signIn`, `signOut` (hard reload) |
| `useInstance()` | singleton: `getInstanceInfo` once per page load and `getSetupStatus`; exposes `features` (including `downloads`), `limits`, URLs, `cliImage`, `version`, and the page's origin: `isTunnel`, `tunnelUrl`, `originUrl` (the tunnel URL through the tunnel, otherwise the public URL) |
| `useApiFetch(path, opts)` | a small reactive GET over `$api` (not `useFetch`), typed by `#shared/types`: `data`, `error`, `pending`, `refresh`; refetches when `path` or `opts.query` change (a null path loads nothing) and drops the answers of superseded requests; `opts.toast` (default true) |
| `usePoll(fn, {intervalMs, enabled})` | polling with visibility pause, in-flight skip and error backoff (§9) |
| `useCursorList(fetchPage)` | generic `Load more` / infinite loading over `nextCursor` or `afterSeq`, with reset on filter change and an epoch guard against stale responses; `loading` covers the first page and "Load more", `refreshing` a re-read of the loaded pages (polls; the "Refresh" button spins on either); a re-read that a "Load more" page overtakes is dropped, so the page stays and the next poll re-reads all pages; a re-read covers at most `maxRefreshPages` pages, and the items loaded beyond them stay behind the re-read ones (joined by `key`, default `id`) with the cursor |
| `useTaskChoices()` | items of a searchable task select (new-scan picker, scans-list task filter): `listTasks?q=<typed text>` debounced 300 ms, labels `<group>/<name>` for group tasks (`taskChoiceLabel`), the chosen task kept as an item, `resolve(ref)` through `getTask` for an id or a personal name and through `listTasks?group=<group>&q=<name>` with an exact name match for a qualified name (never a `%2F` path) |
| `useSidebarCounts()` | singleton poll for the Scans, Nodes and Opt-outs badges (scans of the caller's spaces, `mine=true`; for admins the offline nodes and the pending opt-out requests from `getOptOutBlocklist` `pendingRequests`, `pendingOptOutsLabel`: the count, "200+" above 200) |
| `useGroups()` | singleton list of the groups the caller can choose (`listGroups`, the caller's groups, admins every group; up to 5 pages of 200; groups being deleted hidden), polled and re-read when a page that uses it mounts with a stale list (§9); `byId`, `nameOf`, `refresh` |
| `useAdminGroups(search)`, `useGroup(groupId)` | the admin groups list (cursor paging, name-prefix search, create, delete) and one group with its members and the admin mutations (`updateGroup`, `addGroupMember`, `removeGroupMember`, `deleteGroup`); mutations throw `ApiError` for inline errors |
| `useGroupFilter({initial, spacesOnly, syncQuery})` | the group filter of a list page: `?group=` over the remembered value, sanitising against the loaded groups, the address bar following the filter (`syncQuery`), and the list query (`group`, `userId` or `mine`) through `groupFilterQuery` (§5.25) |
| `useUserLabels()` | creator labels: "you", member names from `getGroup`, emails from `getUser` for admins, else the short id |
| `useNodes(filters, {enabled})`, `useNode(nodeId)`, `useNodeOverview({enabled})`, `useNodeMetrics(nodeId, window, {enabled})` | the nodes table (`listNodes`, polled while `enabled`, a filter change reads at once) with the node mutations (`toast: false`, throwing `ApiError`), one node with its workers and events, the node canvas's overview (`getNodeOverview`, every 5 s while `enabled`, background reads, the last failure in `error`; `reload()` reads at once after a change, and only the latest read's answer is applied) and the node page's node metrics history (`getNodeMetrics` of the chosen window, polled by window while the node is loaded; `history` holds only an answer for the current node and window) (§5.15) |
| `useScan(scanId)` / `useScanActions(scan)` / `useScanNodeAllocations()` / `useAllocatableScans()` | scan polling by state; action availability (`scanActions`) and calls with confirmations and toasts; for admins the node choices (`listNodes`), one scan (`getScan`) and `updateScanNodeAllocations`, all `toast: false`, throwing `ApiError` (§5.13, §5.15); the scan choices of "Allocate scan" (`listScans` of the creating, running and paused scans of every space, `q` debounced 300 ms, the chosen scan kept as an item) |
| `useTestRunStream(testRunId)` | `EventSource` lifecycle, event reducer, polling fallback |
| `useExports(scanId)` | the exports of a scan (§5.13.6): the list (`listExports?scanId=`) with the module-wide following of unsettled exports (`getExport` every 2 s, §9) and the "Export ready" and "Export failed" toasts; `create` (`exportScan`), `remove` (`deleteExport`), `download` (a fresh presigned link of a JSON Lines or CSV export after `downloadsAvailable()`), `openExportModal` and `openLinks` (`useOverlay` with the lazily loaded `ExportModal` and `ExportLinksModal`), `links` (`getExportLinks`, `toast: false`; the caller keeps the answer only while its dialog is open), `revokeLinks` (`revokeExportLinks`) and `downloadManifest` (the export manifest's presigned link, read again with `getExport` when it expires within 30 s) |
| `useScripts()`, `useScript(id)`, `useScriptChoices(space)`, `useScriptActions()` | script lists, one script polled (§9), the searchable script select of "Run script" (scripts of the scan's space), create and delete with toasts |
| `useScriptRuns(scriptId)`, `useScriptRun(runId)`, `useScriptRunLog(run)`, `useScanChoices(space)`, `useScriptRunActions()` | run history, one run polled while active, the incremental log reader (`afterLine`, last 5000 lines), the scan picker's choices (scans of the script's space, `spaceQuery`), start, cancel and restart |
| `useBuildLog(taskId, revision)` | incremental build-log reader (`afterLine`) |
| `useBundle(taskId, revision)` | the revision's bundle: `getRevisionBundle` (404 = none), polled while `queued`/`running`; `create(rebuild)` and `download()` (a fresh presigned link when the current one expires within 30 s) |
| `useSchemaForm(schema)` | subset detection, validator cache (`@cfworker/json-schema`), error mapping |
| `useUiPrefs()` | versioned localStorage store (§14) |
| `useFollowScroll(container, lineCount)` | "Follow log" of `LogView` and `BuildLog`: scrolls to the end on mount and on new lines while following, pauses when scrolled up |
| `useDisclaimer()` | the disclaimer page: `load()` (`getDisclaimer`, on mount and "Refresh" only, never polled), `save(changes)` (`updateDisclaimer` with the loaded `revision`, `toast: false`, throws `ApiError`), `preview(body)` (`previewDisclaimer`) (§5.26) |
| `useOptOutRequests(filters, {enabled})`, `useOptOutList(filters, {enabled})`, `useOptOutRequest(id)`, `useOptOutBlocklist({enabled})`, `useOptOutRefreshJob(blocklist, onSettled)`, `useOptOutActions()` | the opt-out pages (§5.27): the request and opt-out lists over `useCursorList` with `usePoll` (each loads and polls only while `enabled`, i.e. while its tab is open); one request (`getOptOutRequest`) with `request`, `error` (only of the last finished read of the current id) and `notFound` (`request` null after a 404); the blocklist (`useApiFetch` with a poll); `useOptOutRefreshJob` returns `{jobId, state, active, follow}`: it follows the refresh job the tab started until it settles, then the blocklist's `refresh`; `useOptOutActions` holds the mutations `approve`, `reject`, `deleteRequest`, `deleteRequestsOfBlock`, `countPendingOfBlock`, `create`, `update`, `remove`, `refresh`, `check` and `importList`, all `toast: false`, throwing `ApiError`, and `exportUrl(format)`, the href of the export's download links. The links between requests and opt-outs come from the representations (`OptOut.optOutRequestState`, `OptOutRequest.optOuts`), never from a read per id |
| `useCopy()` | `writeClipboard` (`utils/clipboard.ts`: the Clipboard API, then an `execCommand('copy')` fallback whose result is checked) + toast "Copied", or "Copy failed" when both refuse (VueUse's `useClipboard` never reports a refusal) |

## 8. Central fetch wrapper and errors

`plugins/api.ts` provides `$api(url, options)`, a typed function around `ofetch.create({credentials:
'same-origin', retry: 0})`, used by every composable (never raw `$fetch` or `fetch` for `/api`, except
`EventSource` and anchor downloads). It catches errors itself rather than using `onResponseError`,
because ofetch cannot replace the error it throws from a hook. `useApiFetch` is a small composable over
`$api` (not `useFetch`). Per-request options: `toast: false` and `background: true` (below).

- Sends `credentials: 'same-origin'`; browsers add `Origin` themselves (required for cookie mutations).
- Converts the envelope `{error: {code, message, details}}` into `ApiError {status, code, message,
  details, requestId}` (request id from `X-Request-Id`).
- `401` on any route except `/login`/`/setup`: hard navigation to `/login?redirect=<current path>`.
- `403 banned`: sign out and show "Your account is banned" on the login page (`/login?banned=1`). A ban
  deletes the user's sessions first ([auth](auth.md) §5.7), so a browser that was signed in usually sees
  the 401 above; the login page then shows the ban on the next sign-in.
- Other errors: a toast unless the request opted out (`toast: false`, used by forms and the query console
  that show errors inline). Toast: `color: 'error'`, `icon: 'i-lucide-circle-alert'`, title from
  `errorTitle(code)` (`app/utils/errors.ts`; for example `invalidState` "Not possible in the current
  state", `notFound` "Not found", `brokerAlarm` "The message broker is out of resources",
  `tooManyRequests` "Too many requests", `internal` "Unexpected server error"), description = message,
  and for 5xx a "Copy request id" action.
- Network failures (no response) show one deduplicated toast "Cannot reach the orchestrator" at most every
  10 s.
- Background polls never toast, not even for network failures: every poll tick sends its requests with
  `background: true` (lists through `useCursorList.refresh({background: true})`, which passes the flag to
  each page); only first loads and explicit actions such as "Refresh" may toast. After 3 consecutive poll
  failures (`usePoll`) a page-level banner "Live updates paused, retrying…" appears and disappears on the
  next success.

Success feedback: toasts for asynchronous or off-page effects ("Scan paused", "Export ready", "Links revoked"), no
toast when the page visibly changes.

## 9. Data freshness: polling and SSE

The UI polls with short requests. It does not use the API's `wait` long-poll (that is for CLI and MCP
clients, and browser tabs would consume the per-user `SCANTOR_MAX_CONCURRENT_WAITS` budget). The only
server push is the test-run SSE stream, the only streaming endpoint the API offers.

`usePoll` rules: built on `useIntervalFn` + `useDocumentVisibility`; paused while the tab is hidden and
refetched immediately when it becomes visible; skips a tick while the previous request is in flight;
doubles the interval after each failure up to 60 s and resets on success; one interval per singleton, not
per consumer; stops on unmount.

| Data | Interval | Condition |
|---|---|---|
| Scan (`getScan`) | 3 s | `creating`, `running`; 10 s `paused`; 15 s for 3 min after `completedAt` (final recount); then stop |
| In-flight (`listInflightAnalyses`) | 3 s | workers tab visible, scan `running` |
| Workers (`listScanWorkers`) | 5 s | workers tab visible, scan not terminal or with active or pending workers |
| Events (`listScanEvents`) | 10 s | events tab visible, first page only |
| Results table | 10 s | auto-refresh on, scan `running` |
| Retry-failed / user purge job (`getJob`) | 2 s | job `queued`/`running` |
| Exports (`getExport`) | 2 s | export `queued`/`running` (a running parquet export's progress comes from `parquet.progress`) |
| Scans list, overview | 10 s | page visible |
| Tasks list | 30 s | page visible |
| Task detail (`getTask`) | 10 s; 2 s while `latestRevision.state` is `queued`/`building` | page visible |
| Revision + build log | 1 s | `queued`/`building` until the log is `complete` |
| Bundle (`getRevisionBundle`) | 2 s | `BundleModal` open, until the first answer and while the bundle is `queued`/`running` |
| Test run | SSE (`streamTestRun`); fallback 2 s polling | until settled |
| Scripts list | 30 s | page visible |
| Script detail (`getScript`) | 10 s; 3 s while `latestRun` is active | page visible |
| Script run history (`listScriptRuns`) | 10 s | runs tab open |
| Script run (`getScriptRun`) | 2 s | while `queued`/`building`/`running`, then stop |
| Script run log (`getScriptRunLogs`) | 2 s | until the page is `complete` |
| Editor (`getEditor`) | 2 s while `starting`/`stopping`, otherwise 30 s | editor page |
| Nodes list (`listNodes` without `include`), node detail (`getNode` with the daemon configuration and the node resolver report) | 10 s | page visible; the list only in the table view of `/admin/nodes` |
| Node canvas (`getNodeOverview`) | 5 s | canvas view of `/admin/nodes` open, page visible; every read keeps the nodes at the live interval ([nodes](nodes.md) §7.2); read again after every change made on the canvas |
| Node metrics history (`getNodeMetrics`) | 10 s for the windows 15m and 1h, 60 s for 6h and 24h | node page with a loaded node, page visible; a change of the window reads at once; every read keeps the nodes at the live interval |
| Sidebar counts | 15 s | always (signed in); admins also read the offline nodes and the pending opt-out requests |
| Groups (`useGroups`, `listGroups`) | 60 s | from the first page that uses it; a page that mounts re-reads it when the last read is older than 15 s, and a move dialog re-reads it when it opens |
| Admin groups list | 60 s; 10 s while a group is being deleted | page visible |
| Admin group page (`getGroup`) | 10 s | page visible |
| Disclaimer page (`getDisclaimer`) | never | loaded on mount and "Refresh"; the preview re-renders 500 ms after an edit while its tab is open |
| Opt-out requests (`listOptOutRequests`) | 30 s | requests tab open |
| Opt-out list (`listOptOuts`) | 60 s | list tab open |
| Opt-out enforcement (`getOptOutBlocklist`) | 15 s | enforcement tab open |

## 10. Theme and look

- Dark by default (`colorMode.preference: 'dark'`), user-switchable with `ThemeToggle`: a segmented
  control (system / light / dark) with aria-labels "Use system theme", "Use light theme", "Use dark theme";
  the choice persists in color-mode's own storage key `scantor-color-mode`.
- Colors: Nuxt UI tokens only (`primary` green, `neutral` slate); custom markup uses semantic classes
  (`bg-default`, `bg-elevated`, `bg-muted`, `text-muted`, `text-dimmed`, `border-default`) instead of raw
  `gray-*` classes, so a palette change is a single edit. Log and JSON viewers use CSS variables defined in
  `main.css` for both modes (agentor's GitHub palette).
- Density (agentor look): body `text-sm`, metadata `text-xs`, ids and hashes `font-mono text-xs` shortened
  to 8 characters with a copy button, small icon buttons (`size="xs"`, `color="neutral"`,
  `variant="ghost"`/`subtle`), uppercase micro section headers (`text-[10px] font-semibold uppercase
  tracking-wider text-dimmed`), `dl` key/value grids, subtle status badges (`variant="subtle" size="xs"`).
- Fonts: system stacks (`ui.fonts: false`): sans `ui-sans-serif, system-ui, …`, mono `ui-monospace,
  'JetBrains Mono', 'Cascadia Code', Menlo, monospace`.
- Status colors, icons and labels come only from `app/utils/status.ts`:

| Kind | State → color |
|---|---|
| scan | `creating` info · `running` success (pulsing dot, `motion-safe:animate-pulse`) · `paused` warning · `completed` primary · `failed` error · `cancelled` neutral · `deleting`/`deleted` neutral |
| scheduling | `pending` neutral · `running` info · `done` success · `retrying` warning · `failed` error |
| analysis | `pending` neutral · `retrying` warning · `succeeded` success · `failed` error · `lost` warning · `cancelled` neutral |
| revision | `queued` neutral · `building` info · `ready` success · `failed` error |
| test run | `queued` neutral · `building` info · `running` info · `completed` success · `failed` error · `cancelled` neutral |
| script run | `queued` neutral · `building` info · `running` info · `completed` success · `failed` error · `cancelled` neutral |
| worker | `pending` warning · `assigned`/`pulling`/`starting` info · `running` success · `backoff` error · `draining` warning · `stopped` neutral · `lost` error |
| node | `pending` neutral · `online` success · `offline` error · `revoked` neutral; cordoned → extra warning badge |
| resolver | `starting` info · `ready` success · `degraded` warning · `unreachable` warning · `failed` error · `disabled` neutral |
| daemonConfigSource | `env` info · `default` neutral · `override` warning |
| optOutRequest | `pending` warning (`i-lucide-clock`) · `approved` success (`i-lucide-check`) · `rejected` neutral (`i-lucide-x`) |
| optOutResolution | `pending` neutral (`i-lucide-clock`) · `resolved` success (`i-lucide-check`) · `failed` error (`i-lucide-circle-alert`) |
| nodeOptOut | `applied` success · `failed` error · `disabled` neutral |
| metricsHelper | `starting` info · `ready` success · `failed` error · `disabled` neutral |
| health | `ok` success · `degraded` warning · `down` error (the master and its components) |
| masterService | `created` neutral · `starting` info · `running`/`healthy` success · `unhealthy` error · `restarting`/`paused` warning · `removing` neutral · `completed` (a one-shot service that exited with code 0) neutral · `exited`/`dead` error |
| usage | `normal` primary · `high` warning (from 75 %) · `critical` error (from 90 %), the gauges of the node canvas |
| export / job | `queued` neutral · `running` info · `ready`/`succeeded` success · `failed` error · `cancelled` neutral |
| bundle | `queued` neutral · `running` info · `ready` success · `failed` error (as exports) |
| editor | `starting` info · `running` success · `stopping` warning · `stopped` neutral |
| condition severity | `info` info · `warning` warning · `error` error |

- Formatting (`app/utils/format.ts`): relative times ("3 min ago") with the absolute ISO time in a
  tooltip; durations `1h 02m`, `1m 23s`, `850 ms`; bytes in binary units (`1.5 GiB`) and byte rates (`1.5 MiB/s`);
  CPU cores (`0.52 cores`, `1 core`, `12 cores`); counts with `Intl.NumberFormat`; percentages with one decimal, also of
  usage ratios (`42.0 %`).

## 11. Accessibility and test hooks

The Playwright suite selects by role and accessible name ([testing](testing.md) §9); these rules are part
of the contract:

1. Every icon-only button has an `aria-label`; the same text is its tooltip. Buttons with visible text use
   that text as their name. No two buttons in the same region share a name (row actions include the row
   name, for example "Remove passkey MacBook"; file chips "Download <file> of analysis <seq>"). Nuxt UI's
   own icon-only buttons get their tooltip from `SidebarCollapseButton`, `NumberInput` and `CloseButton`;
   a menu trigger nests the tooltip inside the menu (`UDropdownMenu` > `UTooltip` > `UButton`), because
   `UDropdownMenu` renders no element that could carry the tooltip trigger. An icon-only button that is unavailable
   for a reason stays focusable with `aria-disabled="true"` instead of `disabled` (a disabled button gets no pointer
   or focus events, so no tooltip), and the reason joins its name and so its tooltip ("Edit overrides of <name>:
   <reason>"), which tests match by the canonical prefix.
2. Canonical names (tests depend on them): "Refresh", "Open navigation", "Collapse sidebar", "Use system theme",
   "Use light theme", "Use dark theme", "Sign in", "Sign in with passkey", "Sign out", "New task", "New scan",
   "Open in editor", "Publish revision", "Start scan", "Pull from git", "Download workspace", "Delete task",
   "Start test run", "Cancel test run", "Pause scan", "Resume scan", "Scale scan", "Cancel scan", "Retry failed
   analyses", "Restart scan", "Delete scan", "Export results", "Scan actions", "Run query", "Show worker logs",
   "Follow log", "Edit as JSON", "Show value", "Add item", "Copy to clipboard", "Add node", "Node actions",
   "Rotate token", "Revoke token", "Edit overrides", "Reset overrides", "Create key", "Stop editor", "Approve",
   "Deny", "Run script", "Download script", "Delete script", "Cancel script run", "Run again", "Resume",
   "Download source", "Try on 100 analyses", "Run on all", "Add secret", "Back to the script", "Back to the
   scripts", "Bundle", "Create bundle", "Download bundle", "Try again", "Filter by group", "Move task", "Move
   script", "Move scan", "Move credential", "Restart editor", "New group", "Create group", "Save group", "Delete
   group", "Add member", "Back to groups", "Search groups", "Save disclaimer page", "Open disclaimer page",
   "Insert example", "View opt-out request", "Approve opt-out request", "Reject opt-out request", "Delete
   opt-out request", "Delete pending requests", "Add opt-out", "Edit opt-out", "Remove opt-out", "Export opt-outs",
   "Import opt-outs", "Refresh domains and AS numbers", "Check target", "Zoom in", "Zoom out", "Fit view", "Arrange
   nodes", "Edit node", "Cordon", "Open details", "Allocate scan", "Edit node allocation", "Save node allocation",
   "Cancel editing the node allocation", "Node allocations", "Add node allocation", "Save node allocations", "Download
   links", "Revoke links"; radio labels on the consent page: "Read only", "Read and write",
   "Admin". Where the same control repeats within a region, the canonical name is followed by its context ("Add
   item to <field>", "Remove item <n> from <field>", "Show value of <field>", "User actions for <email>", "Group
   actions for <name>", "Move credential <name>", "Remove <email> from <group>", "Opt-out request actions for
   <target>", "Delete pending requests from <clientBlock>", "Remove opt-out <value>", "Remove node allocation of <node>", the controls of a node card: "Node
   actions for <name>", "Edit node <name>", "Edit overrides of <name>", "Cordon <name>", "Open details of <name>",
   "Allocate scan to <name>", "Edit node allocation of <scan> on <name>", "Save node allocation of <scan>", the row
   actions of an export: "Download <format> export <id>", "Download links of parquet export <id>", "Delete <format>
   export <id>"), so tests match these names by their canonical prefix.
3. Non-interactive regions that tests assert on carry `data-testid`: `scan-progress`, `scan-stats`,
   `scan-health`, `condition-<type>`, `build-log`, `build-errors`, `test-run-log`, `analysis-slideover`,
   `secret-reveal`, `unpublished-badge`, `script-run-form`, `script-run-progress`, `script-run-error`,
   `script-run-result`, `script-run-outputs`, `script-run-log`, `script-run-dropped-lines`, `group-badge`,
   `personal-badge`, `editor-groups`, `editor-restart-notice`, `disclaimer-state`, `disclaimer-preview`,
   `opt-out-enforcement`, `opt-out-request`, `node-canvas`, `node-metrics`, `export-links-tunnel-hint`. Table rows carry `data-row-id="<id>"` (analyses:
   `data-row-id="<seq>"`, schema tables: the property path, query results: `seq`, `id` or `_id`, pending
   reasons: the reason); `UTable` cannot set row attributes, so `useTableRowIds` writes the attribute onto
   each rendered row. Tables of resources also bind that id as `get-row-id` (`tableRowId`, which they pass to
   `useTableRowIds` as well), which keys the rendered rows: `UTable` keys them by index otherwise, and after a
   poll that adds, removes or reorders rows, an open row menu would act on the row that took its place. Query
   results, schema tables and in-flight analyses keep the index, because their ids may repeat;
   `test/ui/table-labels.test.ts` checks the binding.
4. Status badges always contain the state text (color is never the only signal). Pulsing indicators use
   `motion-safe:`.
5. Modals and slideovers have a title (`UModal`/`USlideover` `title` or an `aria-labelledby` heading),
   trap focus and return focus on close; `ConfirmModal`'s destructive button names the action ("Delete
   scan"), never just "OK". When they open they focus themselves (`:content="dialogContent"`,
   `app/utils/dialog.ts`), not their first control: that is the header's `CloseButton`, whose tooltip would
   open on the focus as the topmost layer and take the first Escape. A field with `autofocus` still takes
   the focus, and Tab enters the controls.
6. Tables have an `aria-label`, and it is the accessible name of the `<table>` element. `UTable` puts
   the attribute on its wrapper `<div>`, so `useTableRowIds` labels the `<table>` with `aria-labelledby`
   pointing at that wrapper (the label is not repeated, so `[aria-label="<label>"]` still matches one
   element). Sortable headers expose `aria-sort`.
7. No native `confirm()`/`prompt()`/`alert()`.
8. A `UCheckbox` or `USwitch` whose `label` changes also binds that text as `aria-label` (for example the
   confirmation "I want to start about N analyses"): reka-ui names the control once from the text of its
   `<label for>` and does not follow later changes. A static check in `test/ui/toggle-labels.test.ts`
   enforces it.

## 12. Icons

- Only lucide icons (`i-lucide-*`), from the locally installed `@iconify-json/lucide` collection.
- `icon.clientBundle.scan` includes `app/**/*.{vue,ts}` so icons named in `.ts` files (navigation, status
  maps) are bundled; icon names are always literal strings (no `i-lucide-${name}`).
- `fallbackToApi: false`: the app never contacts `api.iconify.design`. The local icon endpoint is moved
  out of `/api` to `/_icons` (public, static data, [api](api.md) §9) so the API auth middleware does not
  guard it.
- A UI test asserts that no request leaves the dashboard origin except to the S3 public origin (downloads,
  image previews) and the editor origin. Through the tunnel no request leaves the tunnel origin.

## 13. Security headers and CSP

**Required headers** on every dashboard response ([security](security.md) HDR-1 to HDR-3), set in Nitro's
`request` hook by `server/plugins/security-headers.ts`. These are never relaxed:

| Header | Value |
|---|---|
| `Content-Security-Policy` | at least `frame-ancestors 'self'; object-src 'none'; base-uri 'self'`; `frame-ancestors 'none'` on `/login`, `/setup` and `/oauth/consent` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `same-origin` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)` |
| `Strict-Transport-Security` | `max-age=31536000` when the request's origin is https: on the public origin when `SCANTOR_PUBLIC_URL` is https, through the tunnel always |
| `Cache-Control` | `no-store` on `/login`, `/setup`, `/oauth/consent` and every `/api/*` response |

The hook runs before every handler, so static assets (`/_nuxt/*`, which Nitro serves before any server
middleware runs), the SPA shell, `/api` answers and errors all carry these headers, HSTS included; there
is no second copy in `routeRules`.

**Full policy.** The hook extends the CSP with defence-in-depth directives. They depend on runtime
origins (`SCANTOR_EDITOR_URL`, `SCANTOR_S3_PUBLIC_URL`) and on the request's origin, so the policies are built
once per origin (public, and tunnel when `SCANTOR_TUNNEL_URL` is set) and each request gets the one of its
origin, in the request hook and in the shell's nonce policy alike (option 1 below adds a per-response value).
The tunnel origin's policy has `frame-src 'none'` (the editor is not served there) and no S3 origin in
`img-src` (its pages cannot reach S3):

```
default-src 'self';
script-src 'self' <inline-script allowance>;
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob: <S3 public origin>;      (tunnel: without the S3 origin)
font-src 'self' data:;
connect-src 'self';
frame-src <editor origin>;                         (tunnel: 'none')
worker-src 'self' blob:;
object-src 'none';
base-uri 'self';
form-action 'self';
frame-ancestors 'self'
```

`<inline-script allowance>` admits the inline scripts of the Nuxt SPA shell. The implementation uses the
first option that works reliably in Nuxt 4 SPA mode, as verified by `ui/headers.spec.ts` (no CSP
violation on any page):

1. a per-request nonce, added to the shell's inline scripts by a Nitro `render:html` hook
   (`server/plugins/security-headers.ts`) and to the header for that response;
2. SHA-256 hashes of the shell's inline scripts, computed by the same hook from the rendered shell
   (constant per deployment);
3. `'unsafe-inline'`, in `script-src` only.

CSP must never break the app. A defence-in-depth directive that blocks something the UI needs is relaxed,
and the reason is recorded in this section; the required headers stay. `script-src` never contains
`'unsafe-eval'` in production, which is why the browser JSON-Schema validator is `@cfworker/json-schema`
rather than ajv (§6.1) and why `app/plugins/zod.ts` sets `z.config({ jitless: true })` while the entry
module evaluates (zod otherwise probes `new Function('')` when it builds its first object schema, which the
CSP blocks and reports on every page with a form); only the development server (`nuxt dev`) adds `'unsafe-eval'` and
`'unsafe-inline'` for Vite. `/api/docs` (the Scalar API reference, `server/routes/api/docs.get.ts`; Nitro's own
Scalar page is disabled because it loads `@scalar/api-reference` unversioned) is the only exception to
`script-src`/`font-src`: its policy is `script-src 'self' <bundle URL>` (no inline scripts, no eval), `style-src
'self' 'unsafe-inline'` and `font-src 'self' data: https://fonts.scalar.com`. The bundle URL names one exact
version of `@scalar/api-reference/dist/browser/standalone.js` on jsDelivr, never the whole CDN origin, and the
page loads it with its `integrity` hash and `crossorigin="anonymous"`, so a changed file is refused
(`server/utils/api-docs.ts`; the pin is in [development](development.md) §11). The page's only other third-party
request is for the Inter and mono fonts the bundle loads from `https://fonts.scalar.com`. The editor host has its
own headers ([editor](editor.md) §8.8).

**The disclaimer page** is not a dashboard response. The orchestrator serves it on its own listener (container port
3002, [api](api.md) §9) with its own headers: `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:
data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`, so it runs no script at all, plus `nosniff`,
`Referrer-Policy: same-origin` (never `no-referrer`, under which browsers send `Origin: null` with the form's POST),
HSTS for an https disclaimer URL and `Cache-Control: no-store` ([security](security.md) DSC-1…12). The dashboard shows
the admin's content only in the preview of §5.26: an `<iframe sandbox="">` whose `srcdoc` is the server's rendering.
The empty `sandbox` gives the frame an opaque origin without scripts, forms, popups or top navigation, so admin-written
HTML can neither read the dashboard nor act in it; a `srcdoc` document inherits the dashboard's policy, so images of
other hosts do not load in the preview (the live page's policy allows `https:` images).

Rendering rules that keep untrusted content harmless: no `v-html` anywhere (lint
rule `vue/no-v-html` as an error), logs are ANSI-stripped text (`stripAnsi`, which also applies bare
carriage returns), result strings, JSON keys and strings, and error, event and condition messages are shown
without escape sequences and control characters (`stripEscapes` in `utils/ansi.ts`, which keeps the rest of
the text), JSON is rendered by `JsonView` as text, result strings are never linkified, file downloads use
presigned URLs with forced `Content-Disposition`/`Content-Type` ([architecture](architecture.md) §11.5).

## 14. Local UI state

- One localStorage key `scantor-ui` holding `{v: 1, …}`, managed by `useUiPrefs()` (module singleton,
  defensive parse and sanitize, unknown versions discarded, writes debounced 500 ms, flushed on
  `beforeunload`). Every read and write is wrapped in `try/catch`; the UI works with storage unavailable.
- Sidebar size and collapse are stored by `UDashboardGroup` (`storage="local"`,
  `storage-key="scantor-dashboard"`); the color mode by color-mode (`scantor-color-mode`).
- Contents of `scantor-ui`:

| Key | Content | Bound |
|---|---|---|
| `resultColumns.<taskId>` | chosen result columns | 200 tasks, LRU |
| `queries.<scanId>` | recent query console inputs | 20 per scan, 50 scans, LRU |
| `testRunDrafts.<taskId>` | last test-run inputs **without** `writeOnly` fields; configs only while their schemas are known, reduced to the declared properties (§5.8) | 50 tasks, LRU |
| `filters.scans` | last scans-list filters `{state, task, group}` (§5.11; `group` is a group filter value of §5.25, and a stored `onlyMine: true` of earlier versions reads as `mine`); other lists start unfiltered | – |
| `nodeCanvas` | the node canvas (§5.15): `positions` of the cards by node id (`master` for the master card) in whole canvas pixels, written when a drag ends (the positions of every card then on the canvas) and emptied by "Arrange nodes"; `viewport` `{x, y, zoom}` after the user panned or zoomed, null after "Fit view" or "Arrange nodes" (the canvas then fits its cards on open) | 500 positions; coordinates within ±1,000,000, zoom 0.05–4; invalid entries are dropped |

- Never stored: tokens, API keys, node tokens, passwords, `writeOnly` values, results, script-run inputs (the
  secrets of a run form are never kept). The only exception
  is the setup token, which stays in `sessionStorage` during setup and is removed afterwards (§5.2).
- Server-side state (who is signed in, scans, results) is always re-read from the API.

## 15. Decisions

1. **Ids in routes** (`/tasks/:taskId`, `/scans/:scanId`): a bare name resolves only in the caller's personal
   space and repeats across spaces, ids work for group resources and for admins too.
2. **Cursor lists use "Load more"/infinite scroll**, no `UPagination`, because every list API is
   cursor-based.
3. **Short polling everywhere except test runs (SSE)**; the UI does not use `wait` long-polls.
4. **Background exports only** in the UI (`exportScan`), never `exportScanInline`.
5. **JSON-Schema forms validate with `@cfworker/json-schema` in the browser** through `UForm`'s
   `validate` prop (an interpreter: no `'unsafe-eval'` in the production CSP; the server's ajv stays
   authoritative); static forms use zod schemas shared with the server (`#shared/schemas`).
6. **Results table projects fields** (`fields=…`) and loads full analyses only in the slideover.
7. **Security headers and the CSP are set in Nitro's `request` hook** (`server/plugins/security-headers.ts`)
   from env-derived origins, so public assets get them too. The static headers and `frame-ancestors`,
   `object-src 'none'` and `base-uri 'self'` are required; the inline SPA scripts are admitted by a nonce
   only if that works reliably in Nuxt 4 SPA mode, otherwise by hashes or a minimal `'unsafe-inline'`
   (§13). CSP never breaks the app.
8. **`@nuxt/fonts` disabled** (`ui.fonts: false`) and the icon endpoint moved to `/_icons` with
   `fallbackToApi: false`: the UI makes no third-party requests at build or run time.
9. **The editor is embedded as an iframe of the separate editor origin** on `/editor`, plus "Open in new
   tab"; every load uses a fresh one-time session URL.
10. **The UI never edits task or script files itself**; editing happens in the editor, over MCP or with the CLI.
11. **Script runs have two buttons**, "Try on 100 analyses" and "Run on all", so a sample run is the default
    gesture; the run log is polled incrementally (`afterLine`) instead of streamed, because runs last days and
    the log is stored anyway.
12. **The UI adapts to the tunnel from the server's answer** (`getInstanceInfo.origin`, `features.editor`,
    `features.downloads`), never from `window.location`: components stay origin-agnostic, features that need the
    public URL are disabled with a tooltip instead of failing, pages that cannot work carry the page meta
    `tunnel: false`, and a persistent sidebar badge explains why ([deployment](deployment.md) §10.2).
13. **One group filter for everyone instead of "Only mine"** (§5.25): users see every space they can access by
    default, like the API, and narrow it to "Personal" or one group; admins keep "Only mine" as one of its values.
    The sidebar's Scans badge counts the caller's spaces (`mine=true`), for admins too, so an admin's badge does
    not count every user's scans.
14. **Qualified names stay out of API paths.** The UI addresses resources by id and resolves a `<group>/<name>`
    reference with `listTasks?group=&q=` and an exact match, and the editor session gets `{open, group}`: a `%2F`
    in a path segment depends on every proxy in front of the master passing it unchanged.
15. **Pickers follow the space of the resource being created or used**, because the server accepts references only
    within one space: upload fields and the git credential select list the target space (`group=<id>`, or nothing
    for the caller's personal space), the script-run scan picker and "Run script" the space of the script or scan
    (`group=<id>`, or `userId=<owner>` for a personal space, never the creator, who may be another member).
16. **Scan pages read the revision through the scan** (`getScanRevision`), because a scan's task may lie in a space
    the caller cannot access (a moved scan, a group scan of a personal task, an ex-member's task), while the pinned
    revision belongs to the scan.
17. **The disclaimer page is edited in the dashboard but rendered only by the server** (§5.26): the preview is the
    server's own rendering in a sandboxed `srcdoc` iframe, so the dashboard never puts admin HTML into its document
    (no `v-html`, no client-side Markdown renderer); it is the server's own rendering of the live page, except that
    images of other hosts do not load there, because the `srcdoc` frame inherits the dashboard's policy (§13). The two admin pages are
    always in the sidebar for admins, independent of `SCANTOR_DISCLAIMER_URL`, because the opt-out list is enforced
    with or without a page; text that anonymous visitors wrote is shown as text only and never linkified.
18. **A parquet export shows download links, not a download** (§5.13.6): its tables and files are many objects, which
    wget, aria2c and `scantor exports download` fetch better than a browser, so the dialog shows copyable commands
    with the export link instead of following presigned links. The links are a secret bound to the signed-in user:
    the dialog reads them on every open and keeps them only while it is open, they never appear in a list,
    representation or toast, and "Revoke links" sits next to them. Because they always name the public URL, the
    dialog is available through the tunnel URL with a hint where the commands work, unlike the download buttons.

## 16. Backbone dependencies

Adopted in [api](api.md): `getInstanceInfo.cliImage` (`<SCANTOR_IMAGE_PREFIX>scantor:<tag>`, where the
tag is the orchestrator version when it is a release version `X.Y.Z`, otherwise `SCANTOR_IMAGE_TAG`; the
same rule as `NodeJoin`, [api](api.md) §4.1), `features.mcpOAuth`, and for admins
`adminTools {enabled, items: [{target, title, url}]}`; `ScanSummary.userId`; the admin operations
`listNodeWorkers` (`GET /api/nodes/{nodeId}/workers`) and `listNodeEvents`
(`GET /api/nodes/{nodeId}/events`); `/_icons/*` as a public non-API route ([api](api.md) §9); `getEditor`
returns `error` (the last start failure, `editors.error`, [data model](data-model.md) §4.15), which §5.10
renders ([api](api.md) §4.18); `getInstanceInfo.origin`, `tunnelUrl` and `features.downloads`, with `mcpUrl`,
`features` and `limits` per request origin ([api](api.md) §4.1). For groups: the space fields `groupId`, `group`
and `ownerId` on every spaced representation, with `userId` as the creator; `Account.groups`; `listGroups` and
`getGroup` for members (`getGroup` gives the new-scan form the group's `canRunPrivileged` and the creator labels the
member names); the list selectors `group`, `userId` and `mine`; `group` on the create routes and `?group=` on
`uploadTask`, `createUpload`, `listUploads` and `listCredentials`; the move routes; `getScanRevision`;
`getEditor.groups` and `restartRequired`, and `group` on `createEditorSession` with the `409 invalidState`
`details.restartRequired`; `pullGitTask {credentialId}` with the `409 invalidState` reason `credentialNotInSpace`;
`secrets` on `restartScriptRun`. For responsible scanning: the `disclaimer` and `opt-outs` operations
([api](api.md) §4.24, §4.25) with `previewDisclaimer` returning the rendered document, `revision` on
`updateDisclaimer`, `confirm` and `confirmationRequired` on `approveOptOutRequest` and `createOptOut`,
`deleteOptOutRequests?state=pending&clientBlock=`, `Node.info.optOut` and the resolver's `stats.optOutDomains`,
`getInstanceInfo.disclaimer`, and the pending reason `optOutNotApplied`. For parquet exports: the format `parquet` of
`exportScan` with the 409 `exportLimitReached`, `Export.parquet` (progress, files, the export manifest's presigned
link) and the operations `getExportLinks` and `revokeExportLinks` ([api](api.md) §4.15).

## 17. Future extensions

| Extension | How the design accommodates it |
|---|---|
| Live scan stream (SSE per scan from change streams) | `useScan` hides the transport; `usePoll` callers switch to an `EventSource` reducer like `useTestRunStream` without page changes. |
| Command palette (`UDashboardSearch`) | navigation items are data in `utils/navigation.ts`; tasks are searchable through `listTasks?q`. |
| Cron / recurring scans | a "Schedules" sidebar item and pages reusing `NewScanForm` (it already produces a `StartScan` body). |
| Scan priorities | one more field in the "Advanced settings" section, driven by `ScanSettings`. |
| Multi-arch revisions | revision facts render `image.platform` as a list; the picker filters nothing today. |
| Groups in the admin users table | the User representation has no groups; adding `groups` to it would give `UserTable` a Groups column without one `listGroups?userId=` call per row. |
| Acting in another user's personal space (admins) | upload fields and the git credential chooser list the admin's own personal space for another user's personal task, because `listUploads` and `listCredentials` select a personal space only implicitly; an owner selector on both would let them follow the resource's space. |
| Moving uploads in the UI | `MoveModal` takes a kind; an uploads page (today uploads are only picked in forms) would add `upload` next to the other kinds. |
| In-browser file edits | `writeTaskFiles`/`deleteTaskFile` exist; a Monaco-free inline editor could reuse `TaskFilesBrowser`. |
| Prometheus/Grafana | the admin tools card list is data from `adminTools`. |
| Per-user node-pool allowances | the node selector field becomes a select of allowed pools. |
| In-app notifications, more channels | toasts already map event-like outcomes; an in-app notifications page would read `events` filtered by the push-notification trigger catalog, and a new channel kind adds a block to the Notifications section. |
| Additional languages and templates | wizard cards come from `listLanguages`, `listScaffolds` and `listTemplates`; no UI change. |
| Scheduled scripts, script-run queue reasons | a schedule section on the script runs tab reusing `ScriptRunForm`; a reason line beside the `queued` badge. |
| Downloads through the tunnel | the download buttons already depend only on `features.downloads`; an orchestrator route that streams the file would let the server switch it on for the tunnel origin. |
| Reading parquet exports in the browser | the export links already serve every table part with byte ranges through presigned redirects; CORS on `/dl` and the file storage would let a duckdb-wasm page in the dialog query the tables without a download. |
