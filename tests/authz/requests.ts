import type { PathParams, QueryParams } from '../helpers/api-client'
import { GIT_REPOS } from '../helpers/fixtures-server'
import { SHARED_DISCLAIMER_PAGE } from '../helpers/singletons'

// The parameter map and the request factories of the authorization matrix (docs/testing.md §8.5, docs/security.md §7):
// a value for every path parameter name and, per operationId, a minimal valid request that addresses or references
// the given resources (A's seeded ids, the ids of group G, or throwaway copies for destructive operations).
// matrix.spec.ts fails for an operation of the OpenAPI document without an entry here, and for an operation that takes
// a target space (`group` in its body or query) without an `intoGroup` request, so a new route cannot skip the matrix:
// add its factory (docs/development.md §9.1, CLAUDE.md "When you change X").

/**
 * The resources a request addresses: A's seeded ids by default, the ids of group G's space for the group cases, throwaway
 * copies for destructive cases.
 */
export interface Ids {
  /** `{group}`: a group of the addressed user (G for A's and G's ids), an id or a name */
  group: string
  /** the space the ids live in: null for a personal space, else the group id (create bodies name it as their target) */
  space: string | null
  /**
   * The name prefix of the run's groups (`authz-<run>`, helpers/authz-seed.ts groupPrefix): a group that `createGroup`
   * makes is named with it, so the teardown removes it should a broken admin check let a non-admin create it.
   */
  groupPrefix: string
  task: string
  revision: string
  scanId: string
  analysisId: string
  fileId: string
  testRunId: string
  testRunFileId: string
  script: string
  scriptRunId: string
  /** a stored output of the script run */
  outputId: string
  exportId: string
  /** a ready parquet export (the export links operations); `exportId` is a jsonl or csv export, which has no links */
  exportParquetId: string
  uploadId: string
  credentialId: string
  keyId: string
  clientId: string
  jobId: string
  workerId: string
  userId: string
  nodeId: string
  template: string
  language: string
  guide: string
  /** git credential host of the fixtures server */
  gitHost: string
  /** scantor version for the machine APIs (X-Scantor-Version, hello) */
  version: string
  /** node identity for the node API */
  instanceId: string
  /** an opt-out (admin-only, no space): the seed's DNS-only domain, or a throwaway one */
  optOutId: string
  /** an opt-out request (admin-only, no space): the seed's pending request, or a throwaway one */
  optOutRequestId: string
}

export interface RequestSpec {
  path?: PathParams
  query?: QueryParams
  /** JSON body, or a Buffer with its Content-Type in `headers` */
  body?: unknown
  headers?: Record<string, string>
}

export interface OperationRequests {
  /** a minimal valid request addressing or referencing `ids`, in the space `ids.space` where the operation takes one */
  valid(ids: Ids): RequestSpec
  /**
   * A side-effect-free variant for principals that may call the operation: it passes the scope checks and then fails
   * validation (or is a no-op), so the "ok" checks of the owner and the admin never create, start or change anything.
   * Absent when `valid` is itself free of side effects or acts only on throwaway copies.
   */
  safe?(ids: Ids): RequestSpec
  /** the body references owned documents (revision, upload, credential): docs/security.md §7 "create references" */
  bodyRefs?: true
  /**
   * For every operation that takes a target space (`group` in its body or query: creates, uploads, moves, the editor's
   * group folder): the request that creates in, moves into or opens the group `ids.group`, addressing `ids` otherwise.
   * A caller who is not a member of that group gets 404 (docs/security.md §7 "target spaces").
   */
  intoGroup?(ids: Ids): RequestSpec
}

/**
 * Path parameters that name a resource of a space, a user's or a group's (another space's value is 404, never 403), and
 * `{group}` (a group the caller is not a member of is 404).
 */
export const OWNED_PARAMS = new Set([
  'group',
  'task',
  'revision',
  'scanId',
  'analysisId',
  'fileId',
  'testRunId',
  'script',
  'scriptRunId',
  'outputId',
  'exportId',
  'uploadId',
  'credentialId',
  'keyId',
  'clientId',
  'jobId',
  'workerId',
])

/** A value for every path parameter name of the document. */
export const PARAMS: Record<string, (ids: Ids) => string> = {
  group: (ids) => ids.group,
  task: (ids) => ids.task,
  revision: (ids) => ids.revision,
  scanId: (ids) => ids.scanId,
  analysisId: (ids) => ids.analysisId,
  fileId: (ids) => ids.fileId,
  testRunId: (ids) => ids.testRunId,
  script: (ids) => ids.script,
  scriptRunId: (ids) => ids.scriptRunId,
  outputId: (ids) => ids.outputId,
  exportId: (ids) => ids.exportId,
  uploadId: (ids) => ids.uploadId,
  credentialId: (ids) => ids.credentialId,
  keyId: (ids) => ids.keyId,
  clientId: (ids) => ids.clientId,
  jobId: (ids) => ids.jobId,
  workerId: (ids) => ids.workerId,
  userId: (ids) => ids.userId,
  nodeId: (ids) => ids.nodeId,
  template: (ids) => ids.template,
  language: (ids) => ids.language,
  guide: (ids) => ids.guide,
  optOutId: (ids) => ids.optOutId,
  optOutRequestId: (ids) => ids.optOutRequestId,
}

const SMALL = { workers: 1, processes: 1, resources: { cpus: 0.25, memoryMiB: 256 } }
/** Settings whose workers can never be placed (no node is in this pool): a scan that wrongly starts never runs. */
const NOWHERE = { ...SMALL, nodeSelector: { pool: 'authz-matrix-nowhere' } }
/** `wait` above its maximum: 400 validationFailed after every scope check, without side effects. */
const BAD_WAIT = { wait: 999 }
const none = (): RequestSpec => ({})
const machine = (ids: Ids) => ({ 'X-Scantor-Version': ids.version, 'User-Agent': `scantor-node/${ids.version}` })
const capacity = { cpus: 1, memoryBytes: 1073741824, diskFreeBytes: 107374182400, dindMode: 'disabled', maxWorkers: 1, egressDenyApplied: true }
/** `info` of postNodeStatus: the capacity and the daemon version. */
const nodeInfo = (ids: Ids) => ({ version: ids.version, ...capacity })
const scantorError = { type: 'taskError', message: 'authz matrix', retryable: false, phase: 'run', attempt: 1, at: new Date(0).toISOString() }
/** An empty gzip stream: never a valid task or script folder. */
const EMPTY_GZIP = Buffer.from('1f8b0800000000000003030000000000000000', 'hex')
/** Below the 1 s minimum of a script run's timeoutMs: 400 validationFailed before any script, run or scan is loaded. */
const BAD_RUN_SETTINGS = { timeoutMs: 1 }
const GZIP = { 'Content-Type': 'application/gzip' }
/**
 * A client block that no request of the suite comes from (the runner submits through Traefik from a private address):
 * the bulk delete of its pending requests deletes nothing.
 */
const FOREIGN_CLIENT_BLOCK = { state: 'pending', clientBlock: '198.51.100.0/24' }
/** The body of a move into `group` (a group id or name; null: the caller's personal space). */
const into = (group: string | null): RequestSpec => ({ body: { group } })
/**
 * The side-effect-free move of a resource: a group resource moves into its own group (a no-op, 200), a personal one
 * gets a body without `group` (400 validationFailed), since `null` names the caller's personal space and would move
 * another user's resource to the admin.
 */
const stay = (ids: Ids): RequestSpec => ({ body: ids.space === null ? {} : { group: ids.space } })

export const REQUESTS: Record<string, OperationRequests> = {
  // ── public, setup, tools ──────────────────────────────────────────────────────────────────────────
  getHealth: { valid: none },
  getSetupStatus: { valid: none },
  createSetupAdmin: { valid: () => ({ body: { email: 'authz-setup@scantor.test', name: 'authz setup', password: 'authz-setup-password-0' } }) },
  createSetupPasskeyToken: { valid: () => ({ body: { email: 'authz-setup@scantor.test', name: 'authz setup' } }) },
  toolsForwardAuth: {
    valid: (ids) => ({ headers: { 'X-Forwarded-Host': `rabbitmq.${ids.gitHost.replace(/^git\./, '')}`, 'X-Forwarded-Uri': '/', 'X-Forwarded-Method': 'GET' } }),
  },

  // ── instance and account (caller-scoped) ──────────────────────────────────────────────────────────
  getInstanceInfo: { valid: none },
  getMetrics: { valid: none },
  getAccount: { valid: none },
  updateAccount: { valid: () => ({ body: { name: 'authz matrix' } }), safe: () => ({ body: { name: '' } }) },
  setAccountPassword: { valid: () => ({ body: { newPassword: 'authz-matrix-password-1' } }), safe: () => ({ body: { newPassword: 'x' } }) },
  removeAccountPassword: { valid: none },
  listApiKeys: { valid: none },
  createApiKey: { valid: () => ({ body: { name: 'authz-matrix', expiresInDays: 1 } }), safe: () => ({ body: { name: '' } }) },
  deleteApiKey: { valid: none },
  listOAuthApps: { valid: none },
  revokeOAuthApp: { valid: none },
  getNotificationSettings: { valid: none },
  updateNotificationSettings: { valid: () => ({ body: { ntfy: { triggers: ['scanFinished'] } } }), safe: () => ({ body: { ntfy: { topic: 'has space' } } }) },
  // Without a saved topic: 409 invalidState after every scope check, so nothing is ever published.
  testNotification: { valid: none },
  createToolsSession: { valid: () => ({ query: { target: 'rabbitmq' } }) },

  // ── catalog ───────────────────────────────────────────────────────────────────────────────────────
  listLanguages: { valid: none },
  listScaffolds: { valid: none },
  listTemplates: { valid: none },
  getTemplate: { valid: none },
  estimateTemplate: { valid: (ids) => ({ body: { scanConfig: { upload: ids.uploadId } } }), bodyRefs: true },
  getGuide: { valid: none },
  getAuthoringGuide: { valid: none },

  // ── credentials ───────────────────────────────────────────────────────────────────────────────────
  listCredentials: { valid: none },
  createCredential: {
    valid: (ids) => ({ body: { kind: 'gitToken', name: 'authz-matrix', host: ids.gitHost, username: 'authz', token: 'authz-token' } }),
    safe: (ids) => ({ body: { kind: 'gitToken', name: '', host: ids.gitHost, username: 'authz', token: 'authz-token' } }),
    intoGroup: (ids) => ({
      body: { kind: 'gitToken', name: 'authz-matrix-group', host: ids.gitHost, username: 'authz', token: 'authz-token', group: ids.group },
    }),
  },
  updateCredential: { valid: () => ({ body: { name: 'authz-renamed' } }) },
  deleteCredential: { valid: none },
  moveCredential: { valid: () => into(null), safe: stay, intoGroup: (ids) => into(ids.group) },

  // ── tasks, files, git ─────────────────────────────────────────────────────────────────────────────
  listTasks: { valid: none },
  createTask: {
    valid: () => ({ body: { name: 'authz-matrix-task', language: 'python' } }),
    safe: () => ({ body: { name: 'new', language: 'python' } }),
    intoGroup: (ids) => ({ body: { name: 'authz-matrix-group-task', language: 'python', group: ids.group } }),
  },
  uploadTask: {
    valid: () => ({ body: EMPTY_GZIP, headers: GZIP, query: { publish: false } }),
    safe: () => ({ body: EMPTY_GZIP, headers: GZIP, query: BAD_WAIT }),
    // The group is resolved before the archive is read.
    intoGroup: (ids) => ({ body: EMPTY_GZIP, headers: GZIP, query: { publish: false, group: ids.group } }),
  },
  // The credential must lie in the import's target space (`ids.space`).
  importGitTask: {
    valid: (ids) => ({ body: { url: GIT_REPOS.private, credentialId: ids.credentialId, group: ids.space } }),
    safe: (ids) => ({ body: { url: 'ext::sh -c touch% /tmp/pwned', credentialId: ids.credentialId, group: ids.space } }),
    bodyRefs: true,
    intoGroup: (ids) => ({ body: { url: GIT_REPOS.private, group: ids.group } }),
  },
  getTask: { valid: none },
  deleteTask: { valid: none },
  getTaskWorkspace: { valid: none },
  downloadTaskWorkspace: { valid: none },
  listTaskFiles: { valid: () => ({ query: { recursive: true } }) },
  readTaskFile: { valid: () => ({ query: { path: 'scantor.yaml' } }) },
  writeTaskFiles: { valid: () => ({ body: { files: { 'authz-notes.txt': 'written by the authorization matrix\n' } } }) },
  deleteTaskFile: { valid: () => ({ query: { path: 'scantor.yaml' } }) },
  pullGitTask: { valid: () => ({ body: {} }) },
  moveTask: { valid: () => into(null), safe: stay, intoGroup: (ids) => into(ids.group) },

  // ── revisions and test runs ───────────────────────────────────────────────────────────────────────
  listRevisions: { valid: none },
  publishRevision: { valid: () => ({ body: { message: 'authz matrix' } }), safe: () => ({ body: {}, query: BAD_WAIT }) },
  getRevision: { valid: none },
  getRevisionBuildLog: { valid: none },
  downloadRevisionSource: { valid: none },
  // The seed created A's bundle (so the reads find one); the owner's and the admin's create is the 400 of BAD_WAIT.
  createRevisionBundle: { valid: none, safe: () => ({ query: BAD_WAIT }) },
  getRevisionBundle: { valid: none },
  listTestRuns: { valid: none },
  testTask: { valid: () => ({ body: { scanConfig: { items: ['authz-matrix'] }, limit: 1 } }), safe: () => ({ body: {}, query: BAD_WAIT }) },
  getTestRun: { valid: () => ({ query: { analyses: true } }) },
  cancelTestRun: { valid: none },
  getTestRunFileDownload: { valid: (ids) => ({ path: { fileId: ids.testRunFileId } }) },
  readTestRunFile: { valid: (ids) => ({ path: { fileId: ids.testRunFileId } }) },
  streamTestRun: { valid: none },

  // ── scripts, files and runs ───────────────────────────────────────────────────────────────────────
  listScripts: { valid: none },
  createScript: {
    valid: () => ({ body: { name: 'authz-matrix-script' } }),
    safe: () => ({ body: { name: 'new' } }),
    intoGroup: (ids) => ({ body: { name: 'authz-matrix-group-script', group: ids.group } }),
  },
  uploadScript: {
    valid: () => ({ body: EMPTY_GZIP, headers: GZIP }),
    safe: () => ({ body: EMPTY_GZIP, headers: GZIP, query: { force: 'maybe' } }),
    intoGroup: (ids) => ({ body: EMPTY_GZIP, headers: GZIP, query: { group: ids.group } }),
  },
  getScript: { valid: none },
  deleteScript: { valid: none },
  downloadScriptWorkspace: { valid: none },
  listScriptFiles: { valid: () => ({ query: { recursive: true } }) },
  readScriptFile: { valid: () => ({ query: { path: 'scantor-script.yaml' } }) },
  writeScriptFiles: { valid: () => ({ body: { files: { 'authz-notes.txt': 'written by the authorization matrix\n' } } }) },
  deleteScriptFile: { valid: () => ({ query: { path: 'scantor-script.yaml' } }) },
  moveScript: { valid: () => into(null), safe: stay, intoGroup: (ids) => into(ids.group) },
  startScriptRun: {
    valid: (ids) => ({ body: { scans: [ids.scanId], settings: { limit: 1 } } }),
    safe: (ids) => ({ body: { scans: [ids.scanId], settings: BAD_RUN_SETTINGS } }),
    bodyRefs: true,
  },
  listScriptRuns: { valid: none },
  getScriptRun: { valid: none },
  // A's seeded run is completed: 409 invalidState for every principal that may call it.
  cancelScriptRun: { valid: none },
  restartScriptRun: { valid: () => ({ body: { settings: { limit: 1 } } }), safe: () => ({ body: { settings: BAD_RUN_SETTINGS } }) },
  getScriptRunLogs: { valid: () => ({ query: { limit: 10 } }) },
  getScriptRunOutputDownload: { valid: none },
  readScriptRunOutput: { valid: none },
  getScriptRunSourceDownload: { valid: none },

  // ── uploads ───────────────────────────────────────────────────────────────────────────────────────
  listUploads: { valid: none },
  createUpload: {
    valid: () => ({ body: Buffer.from('authz.example\n'), headers: { 'Content-Type': 'text/plain' }, query: { name: 'authz-matrix.txt', kind: 'list' } }),
    safe: () => ({ body: Buffer.from('authz.example\n'), headers: { 'Content-Type': 'text/plain' }, query: { name: 'authz-matrix.txt', kind: 'bogus' } }),
    // The group is resolved before the body is read.
    intoGroup: (ids) => ({
      body: Buffer.from('authz.example\n'),
      headers: { 'Content-Type': 'text/plain' },
      query: { name: 'authz-matrix-group.txt', kind: 'list', group: ids.group },
    }),
  },
  getUpload: { valid: none },
  deleteUpload: { valid: none },
  moveUpload: { valid: () => into(null), safe: stay, intoGroup: (ids) => into(ids.group) },

  // ── scans, analyses, exports, jobs ────────────────────────────────────────────────────────────────
  listScans: { valid: none },
  startScan: {
    valid: (ids) => ({ body: { revision: ids.revision, scanConfig: { items: ['authz-matrix'] }, settings: SMALL } }),
    safe: (ids) => ({ body: { revision: ids.revision, settings: { ...SMALL, workers: 0 } } }),
    bodyRefs: true,
    intoGroup: (ids) => ({ body: { revision: ids.revision, scanConfig: { items: ['authz-matrix'] }, settings: NOWHERE, group: ids.group } }),
  },
  getScan: { valid: none },
  getScanRevision: { valid: none },
  deleteScan: { valid: none },
  pauseScan: { valid: none },
  resumeScan: { valid: none },
  cancelScan: { valid: none },
  restartScan: { valid: () => ({ body: { name: 'authz-matrix-restart' } }), safe: () => ({ body: { settings: { workers: 0 } } }) },
  scaleScan: { valid: () => ({ body: { workers: 1 } }) },
  // Admin only, on A's completed scan (409 invalidState); a scan node limit of 0 only keeps runners away from the node,
  // so even a wrongly accepted request places no work anywhere. `safe` fails validation.
  updateScanNodeAllocations: { valid: (ids) => ({ body: { nodes: [{ nodeId: ids.nodeId, maxWorkers: 0 }] } }), safe: () => ({ body: {} }) },
  retryFailedAnalyses: { valid: none },
  moveScan: { valid: () => into(null), safe: stay, intoGroup: (ids) => into(ids.group) },
  listScanConditions: { valid: none },
  listScanEvents: { valid: none },
  listInflightAnalyses: { valid: none },
  listScanWorkers: { valid: none },
  getWorkerLogs: { valid: () => ({ query: { wait: 0 } }) },
  listAnalyses: { valid: none },
  queryAnalyses: { valid: () => ({ body: { filter: {}, limit: 1 } }) },
  aggregateAnalyses: { valid: () => ({ body: { pipeline: [{ $count: 'n' }] } }) },
  exportScanInline: { valid: () => ({ query: { format: 'jsonl' } }) },
  exportScan: { valid: () => ({ body: { format: 'jsonl' } }), safe: () => ({ body: { format: 'jsonl' }, query: BAD_WAIT }) },
  getAnalysis: { valid: none },
  getFileDownload: { valid: none },
  readAnalysisFile: { valid: none },
  listExports: { valid: none },
  getExport: { valid: none },
  deleteExport: { valid: none },
  // The seeded ready parquet export; issuing links changes nothing stored.
  getExportLinks: { valid: (ids) => ({ path: { exportId: ids.exportParquetId } }) },
  // Revoking bumps the link epoch (and `updatedAt`) of the seeded parquet export; `safe` addresses the jsonl export,
  // which has no links (409 invalidState after every scope check).
  revokeExportLinks: { valid: (ids) => ({ path: { exportId: ids.exportParquetId } }), safe: (ids) => ({ path: { exportId: ids.exportId } }) },
  listJobs: { valid: none },
  getJob: { valid: none },

  // ── editor (always the caller's own) ──────────────────────────────────────────────────────────────
  getEditor: { valid: none },
  // A group folder resolves by membership only, also for admins, before the editor starts.
  createEditorSession: {
    valid: () => ({ body: {} }),
    safe: () => ({ body: { open: 'new' } }),
    intoGroup: (ids) => ({ body: { open: 'alpha', group: ids.group } }),
  },
  stopEditor: { valid: none },

  // ── groups (members read, admins manage) ──────────────────────────────────────────────────────────
  listGroups: { valid: none },
  getGroup: { valid: none },
  createGroup: { valid: (ids) => ({ body: { name: `${ids.groupPrefix}-matrix-group` } }), safe: () => ({ body: { name: 'Not A Slug' } }) },
  updateGroup: { valid: () => ({ body: { description: 'authz matrix' } }), safe: () => ({ body: {} }) },
  // The admin's targets are a throwaway group and user; `{group}` of A's ids is G, which a non-admin never reaches.
  deleteGroup: { valid: none },
  addGroupMember: { valid: none },
  removeGroupMember: { valid: none },

  // ── users and nodes (admin) ───────────────────────────────────────────────────────────────────────
  listUsers: { valid: none },
  createUser: {
    valid: () => ({ body: { email: 'authz-matrix-user@scantor.test', name: 'authz matrix', password: 'authz-matrix-password-2' } }),
    safe: () => ({ body: { email: 'not-an-email', name: 'authz matrix', password: 'authz-matrix-password-2' } }),
  },
  getUser: { valid: none },
  updateUser: { valid: () => ({ body: { name: 'authz matrix renamed' } }) },
  setUserPassword: { valid: () => ({ body: { password: 'authz-matrix-password-3' } }) },
  banUser: { valid: () => ({ body: { reason: 'authz matrix', cancelScans: false } }) },
  unbanUser: { valid: none },
  deleteUser: { valid: none },
  listNodes: { valid: none },
  createNode: { valid: () => ({ body: { name: 'authz-matrix-node', pool: 'authz-matrix' } }), safe: () => ({ body: { name: '' } }) },
  getNode: { valid: none },
  updateNode: { valid: () => ({ body: { cordoned: true } }) },
  getNodeJoin: { valid: none },
  rotateNodeToken: { valid: none },
  revokeNodeToken: { valid: none },
  deleteNode: { valid: none },
  listNodeWorkers: { valid: none },
  listNodeEvents: { valid: none },
  // Reads; an admin's read turns the live interval on for a minute (docs/nodes.md §7.2), which changes nothing stored.
  getNodeMetrics: { valid: () => ({ query: { window: '15m' } }) },
  getNodeOverview: { valid: none },
  // On the admin's throwaway target, a node without a daemon instance, a valid patch ends in 409
  // daemonOverridesUnavailable (an allowed answer); `safe` fails validation.
  updateNodeDaemonOverrides: { valid: () => ({ body: { maxWorkers: 4 } }), safe: () => ({ body: {} }) },
  deleteNodeDaemonOverrides: { valid: none },

  // ── disclaimer page and opt-outs (admin) ──────────────────────────────────────────────────────────
  // Master-wide documents: the admin's requests change nothing (`safe`) or act on throwaways (AUTHZ-008).
  getDisclaimer: { valid: none },
  // The page global setup published, sent again unchanged: it stays published with the form (helpers/singletons.ts).
  updateDisclaimer: { valid: () => ({ body: { ...SHARED_DISCLAIMER_PAGE } }), safe: () => ({ body: {} }) },
  previewDisclaimer: { valid: () => ({ body: { format: 'markdown', title: 'authz matrix', content: '# authz matrix\n\n{{optOutForm}}\n' } }) },
  listOptOutRequests: { valid: () => ({ query: { state: 'pending' } }) },
  getOptOutRequest: { valid: none },
  // Approving the seed's request would create an opt-out; `safe` names a target the request does not have (400).
  approveOptOutRequest: { valid: () => ({ body: { note: 'authz matrix' } }), safe: () => ({ body: { targets: [{ value: '192.0.2.1' }] } }) },
  rejectOptOutRequest: { valid: () => ({ body: { note: 'authz matrix' } }), safe: () => ({ body: { note: 'x'.repeat(1001) } }) },
  // The admin's target is a throwaway request; the bulk delete selects a block none of the suite's requests is in.
  deleteOptOutRequest: { valid: none },
  deleteOptOutRequests: { valid: () => ({ query: FOREIGN_CLIENT_BLOCK }) },
  listOptOuts: { valid: () => ({ query: { kind: 'domain' } }) },
  // DNS-only below .example: even a wrongly accepted create adds no address coverage.
  createOptOut: {
    valid: () => ({ body: { target: 'authz-matrix.example', blockAddresses: false, note: 'authz matrix' } }),
    safe: () => ({ body: { target: 'not a target' } }),
  },
  getOptOut: { valid: none },
  updateOptOut: { valid: () => ({ body: { note: 'authz matrix' } }), safe: () => ({ body: {} }) },
  deleteOptOut: { valid: none },
  getOptOutBlocklist: { valid: () => ({ query: { prefixes: true } }) },
  // A full refresh re-resolves every domain and AS number of the list; `safe` fails validation.
  refreshOptOuts: { valid: () => ({ body: { full: false } }), safe: () => ({ body: { full: 'yes' } }) },
  checkOptOut: { valid: () => ({ body: { target: '192.0.2.1' } }) },
  exportOptOuts: { valid: none },
  // DNS-only below .example like createOptOut; the admin's `safe` import has no entry (400), so it never adds one.
  importOptOuts: {
    valid: () => ({ body: { optOuts: [{ value: 'authz-matrix-import.example', blockAddresses: false, note: 'authz matrix' }] } }),
    safe: () => ({ body: { optOuts: [] } }),
  },

  // ── node API ──────────────────────────────────────────────────────────────────────────────────────
  nodeHello: {
    valid: (ids) => ({
      headers: machine(ids),
      body: {
        instanceId: ids.instanceId,
        version: ids.version,
        info: { hostname: 'authz-matrix', os: 'linux', arch: 'amd64', kernel: '6.0.0', dockerVersion: '29.9.2', ...capacity },
      },
    }),
  },
  getNodeAssignments: { valid: (ids) => ({ headers: { ...machine(ids), 'X-Scantor-Instance-Id': ids.instanceId }, query: { wait: 0 } }) },
  getNodeOptOut: { valid: (ids) => ({ headers: { ...machine(ids), 'X-Scantor-Instance-Id': ids.instanceId } }) },
  postNodeStatus: {
    valid: (ids) => ({
      headers: { ...machine(ids), 'X-Scantor-Instance-Id': ids.instanceId },
      body: {
        instanceId: ids.instanceId,
        appliedRev: 0,
        clockOffsetMs: 0,
        info: nodeInfo(ids),
        workers: [{ workerId: ids.workerId, state: 'running', containerId: 'authzmatrix0', restarts: 0 }],
      },
    }),
  },
  postWorkerLogs: {
    valid: (ids) => ({
      headers: { ...machine(ids), 'X-Scantor-Instance-Id': ids.instanceId },
      body: { requestId: '00000000-0000-4000-8000-000000000000', text: 'authz matrix\n', bytes: 13, truncated: false, collectedAt: new Date(0).toISOString() },
    }),
  },
  getRegistryToken: { valid: (ids) => ({ query: { service: 'scantor-registry', scope: `repository:tasks/${ids.task}:pull` } }) },
  createRegistryToken: {
    valid: (ids) => ({
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: Buffer.from(
        new URLSearchParams({
          grant_type: 'password',
          service: 'scantor-registry',
          username: 'node',
          password: 'snt_invalid',
          scope: `repository:tasks/${ids.task}:pull`,
        }).toString(),
      ),
    }),
  },

  // ── runtime API (worker tokens) ───────────────────────────────────────────────────────────────────
  runtimeBootstrap: { valid: (ids) => ({ headers: { 'X-Scantor-Version': ids.version } }) },
  runtimeState: {
    valid: (ids) => ({
      headers: { 'X-Scantor-Version': ids.version },
      body: { processes: { running: 1, busy: 0 }, busy: [], consuming: false, clockOffsetMs: 0, tmpFreeBytes: 1073741824 },
    }),
  },
  runtimePresignUploads: {
    valid: (ids) => ({
      headers: { 'X-Scantor-Version': ids.version },
      body: {
        seq: 0,
        round: 1,
        attempt: 1,
        executionId: '00000000-0000-4000-8000-000000000001',
        files: [{ name: 'authz.txt', size: 5, contentType: 'text/plain' }],
      },
    }),
  },
  runtimeAnalysesStatus: { valid: (ids) => ({ headers: { 'X-Scantor-Version': ids.version }, body: { seqs: [0] } }) },
  runtimeReportError: { valid: (ids) => ({ headers: { 'X-Scantor-Version': ids.version }, body: { fatal: false, error: scantorError } }) },
  schedulerResolved: {
    valid: (ids) => ({
      headers: { 'X-Scantor-Version': ids.version },
      body: { epoch: 0, key: 'authz', template: 'list', scanConfig: {}, provenance: {}, expectedTotal: 1 },
    }),
  },
  schedulerCheckpoint: { valid: (ids) => ({ headers: { 'X-Scantor-Version': ids.version }, body: { epoch: 0, confirmed: 0, tailHash: null } }) },
  schedulerDone: { valid: (ids) => ({ headers: { 'X-Scantor-Version': ids.version }, body: { epoch: 0, outcome: 'done', confirmed: 0, tailHash: null } }) },

  // ── script runtime API (script-run tokens, from the scripts network only) ─────────────────────────────
  scriptRuntimeBootstrap: { valid: none },
  scriptRuntimeStreamAnalyses: { valid: () => ({ body: { status: ['succeeded'], fileUrls: false } }) },
  scriptRuntimeAggregate: { valid: () => ({ body: { pipeline: [{ $count: 'n' }] } }) },
  scriptRuntimeFileUrl: { valid: none },
  scriptRuntimeProgress: { valid: () => ({ body: { done: 0, total: 1, message: 'authz matrix' } }) },
  scriptRuntimeCheckpoint: { valid: () => ({ body: { state: { authz: true } } }) },
  scriptRuntimeDescribe: { valid: () => ({ body: { configSchema: null, resultSchema: null } }) },
  scriptRuntimeCreateOutput: { valid: () => ({ body: { name: 'authz.txt', contentType: 'text/plain' } }) },
  scriptRuntimeCreateOutputPart: { valid: () => ({ body: { partNumber: 1, size: 5 } }) },
  scriptRuntimeCompleteOutput: { valid: () => ({ body: { parts: [{ partNumber: 1, etag: '"authz"' }], sha256: '0'.repeat(64) } }) },
  scriptRuntimeOutputUrl: { valid: none },
  scriptRuntimeFinish: { valid: () => ({ body: { result: { authz: true } } }) },
}
