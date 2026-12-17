// Enum value lists shared by server, UI and tests (docs/data-model.md, docs/api.md). Every list is the single
// source of its values; types are derived from the lists so that adding a value is a one-line change.

export const SCAN_STATES = ['creating', 'running', 'paused', 'completed', 'failed', 'cancelled', 'deleting', 'deleted'] as const
export type ScanState = (typeof SCAN_STATES)[number]
export const TERMINAL_SCAN_STATES = ['completed', 'failed', 'cancelled'] as const satisfies readonly ScanState[]
export const ACTIVE_SCAN_STATES = ['creating', 'running', 'paused'] as const satisfies readonly ScanState[]

export const SCHEDULING_STATES = ['pending', 'running', 'done', 'retrying', 'failed'] as const
export type SchedulingState = (typeof SCHEDULING_STATES)[number]

export const STATE_REASON_CODES = ['user', 'failureRate', 'schedulingFailed', 'completed', 'stalled', 'revisionUnavailable'] as const
export type StateReasonCode = (typeof STATE_REASON_CODES)[number]

export const ANALYSIS_STATUSES = ['pending', 'retrying', 'succeeded', 'failed', 'lost', 'cancelled'] as const
export type AnalysisStatus = (typeof ANALYSIS_STATUSES)[number]
export const TERMINAL_ANALYSIS_STATUSES = ['succeeded', 'failed', 'lost', 'cancelled'] as const satisfies readonly AnalysisStatus[]

export const TEST_RUN_ANALYSIS_STATUSES = ['succeeded', 'failed'] as const
export type TestRunAnalysisStatus = (typeof TEST_RUN_ANALYSIS_STATUSES)[number]

export const REVISION_STATES = ['queued', 'building', 'ready', 'failed'] as const
export type RevisionState = (typeof REVISION_STATES)[number]

export const TEST_RUN_STATES = ['queued', 'building', 'running', 'completed', 'failed', 'cancelled'] as const
export type TestRunState = (typeof TEST_RUN_STATES)[number]
export const TERMINAL_TEST_RUN_STATES = ['completed', 'failed', 'cancelled'] as const satisfies readonly TestRunState[]

export const WORKER_STATES = ['pending', 'assigned', 'pulling', 'starting', 'running', 'backoff', 'draining', 'stopped', 'lost'] as const
export type WorkerState = (typeof WORKER_STATES)[number]
/** Active states count against node capacity and the user's maxWorkers; the worker token is valid only in them. */
export const ACTIVE_WORKER_STATES = ['assigned', 'pulling', 'starting', 'running', 'backoff', 'draining'] as const satisfies readonly WorkerState[]
export const TERMINAL_WORKER_STATES = ['stopped', 'lost'] as const satisfies readonly WorkerState[]

export const WORKER_ROLES = ['scheduler', 'runner'] as const
export type WorkerRole = (typeof WORKER_ROLES)[number]

export const NODE_STATES = ['pending', 'online', 'offline', 'revoked'] as const
export type NodeState = (typeof NODE_STATES)[number]

export const ENDPOINT_PROFILES = ['internal', 'public'] as const
export type EndpointProfile = (typeof ENDPOINT_PROFILES)[number]

export const DIND_MODES = ['disabled', 'sysbox', 'privileged'] as const
export type DindMode = (typeof DIND_MODES)[number]

export const JOB_KINDS = [
  'revisionBuild',
  'testRun',
  'scanDelete',
  'scanRetryFailed',
  'export',
  'taskDelete',
  'userPurge',
  'notification',
  'scriptRun',
  'scriptDelete',
  'bundle',
  'groupDelete',
  'optOutRefresh',
  'optOutPreview',
] as const
export type JobKind = (typeof JOB_KINDS)[number]

export const JOB_STATES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const
export type JobState = (typeof JOB_STATES)[number]
export const TERMINAL_JOB_STATES = ['succeeded', 'failed', 'cancelled'] as const satisfies readonly JobState[]

export const JOB_SUBJECT_KINDS = [
  'revision',
  'testRun',
  'scan',
  'export',
  'task',
  'user',
  'notification',
  'scriptRun',
  'script',
  'bundle',
  'group',
  'optOut',
] as const
export type JobSubjectKind = (typeof JOB_SUBJECT_KINDS)[number]

export const EXPORT_STATES = ['queued', 'running', 'ready', 'failed'] as const
export type ExportState = (typeof EXPORT_STATES)[number]

export const EXPORT_FORMATS = ['jsonl', 'csv', 'parquet'] as const
export type ExportFormat = (typeof EXPORT_FORMATS)[number]
/** The formats of one file each, also served inline (exportScanInline); `parquet` runs only in the background. */
export const INLINE_EXPORT_FORMATS = ['jsonl', 'csv'] as const satisfies readonly ExportFormat[]
export type InlineExportFormat = (typeof INLINE_EXPORT_FORMATS)[number]
/** Why a schema node of a parquet export became a JSON column (schemas/export-writer.schema.json `$defs/jsonReason`). */
export const EXPORT_JSON_REASONS = [
  'secretRoot',
  'nullOnly',
  'mixedEnum',
  'openObject',
  'tuple',
  'mixedUnion',
  'unsupported',
  'recursive',
  'remoteRef',
  'tooDeep',
  'tooManyLeaves',
  'emptyStruct',
  'caseCollision',
  'emptyName',
  'noSchema',
] as const
export type ExportJsonReason = (typeof EXPORT_JSON_REASONS)[number]

export const BUNDLE_STATES = ['queued', 'running', 'ready', 'failed'] as const
export type BundleState = (typeof BUNDLE_STATES)[number]

export const EDITOR_STATES = ['starting', 'running', 'stopping', 'stopped'] as const
export type EditorState = (typeof EDITOR_STATES)[number]

export const CONDITION_TYPES = [
  'workersPending',
  'crashLoop',
  'imagePullFailed',
  'workerErrors',
  'schedulerRestarting',
  'schedulingFailed',
  'topologyFailed',
  'brokerAlarm',
  'breakerTripped',
  'stalled',
  'clockSkew',
] as const
export type ConditionType = (typeof CONDITION_TYPES)[number]

export const SEVERITIES = ['info', 'warning', 'error'] as const
export type Severity = (typeof SEVERITIES)[number]

export const EVENT_LEVELS = ['info', 'warning', 'error'] as const
export type EventLevel = (typeof EVENT_LEVELS)[number]

/** Events a move writes into the new space (`{from: {groupId}, to: {groupId}, by}`, docs/data-model.md §4.11). */
export const MOVE_EVENT_TYPES = ['task.moved', 'script.moved', 'scan.moved', 'upload.moved', 'credential.moved'] as const
export type MoveEventType = (typeof MOVE_EVENT_TYPES)[number]

export const PENDING_REASONS = [
  'noNodes',
  'archMismatch',
  'selectorMismatch',
  'insufficientCapacity',
  'userMaxWorkers',
  'groupMaxWorkers',
  'dindUnavailable',
  'diskLow',
  'pullLimit',
  'optOutNotApplied',
  'nodeAllocation',
  'scanNodeLimit',
] as const
export type PendingReason = (typeof PENDING_REASONS)[number]

export const SCANTOR_ERROR_TYPES = ['taskError', 'fatal', 'retry', 'timeout', 'crash', 'validation', 'platform', 'cancelled'] as const
export type ScantorErrorType = (typeof SCANTOR_ERROR_TYPES)[number]

export const SCANTOR_ERROR_PHASES = ['bootstrap', 'schedule', 'run', 'validate', 'upload', 'publish', 'platform', 'ingest'] as const
export type ScantorErrorPhase = (typeof SCANTOR_ERROR_PHASES)[number]

/** Task-pipeline phases; test runs additionally use `config` and `schedule`. */
export const BUILD_ERROR_PHASES = ['pack', 'static', 'build', 'describe', 'check', 'push', 'platform', 'config', 'schedule'] as const
export type BuildErrorPhase = (typeof BUILD_ERROR_PHASES)[number]

export const TASK_SOURCE_KINDS = ['scaffold', 'upload', 'git'] as const
export type TaskSourceKind = (typeof TASK_SOURCE_KINDS)[number]

export const SCRIPT_SOURCE_KINDS = ['scaffold', 'upload'] as const
export type ScriptSourceKind = (typeof SCRIPT_SOURCE_KINDS)[number]

export const SCRIPT_RUN_STATES = ['queued', 'building', 'running', 'completed', 'failed', 'cancelled'] as const
export type ScriptRunState = (typeof SCRIPT_RUN_STATES)[number]
/** Active script runs hold a job; the script-run token is valid only while the run is `running`. */
export const ACTIVE_SCRIPT_RUN_STATES = ['queued', 'building', 'running'] as const satisfies readonly ScriptRunState[]
export const TERMINAL_SCRIPT_RUN_STATES = ['completed', 'failed', 'cancelled'] as const satisfies readonly ScriptRunState[]

/** Streams of a script run's log: build events, the container's stdout and stderr, and platform notices. */
export const SCRIPT_RUN_LOG_STREAMS = ['build', 'stdout', 'stderr', 'system'] as const
export type ScriptRunLogStream = (typeof SCRIPT_RUN_LOG_STREAMS)[number]

export const SCRIPT_RUN_ERROR_TYPES = ['scriptError', 'validation', 'timeout', 'crash', 'platform'] as const
export type ScriptRunErrorType = (typeof SCRIPT_RUN_ERROR_TYPES)[number]
/** The error types a script reports itself through `finish`; the others are decided by the platform. */
export const SCRIPT_REPORTED_ERROR_TYPES = ['scriptError', 'validation'] as const satisfies readonly ScriptRunErrorType[]

export const SCRIPT_OUTPUT_STATES = ['pending', 'stored'] as const
export type ScriptOutputState = (typeof SCRIPT_OUTPUT_STATES)[number]

export const REVISION_SOURCE_KINDS = ['workspace', 'upload', 'git'] as const
export type RevisionSourceKind = (typeof REVISION_SOURCE_KINDS)[number]

export const UPLOAD_KINDS = ['list'] as const
export type UploadKind = (typeof UPLOAD_KINDS)[number]

export const CREDENTIAL_KINDS = ['gitToken'] as const
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number]

export const USER_ROLES = ['admin', 'user'] as const
export type UserRole = (typeof USER_ROLES)[number]

export const API_KEY_CONFIG_IDS = ['default', 'editor'] as const
export type ApiKeyConfigId = (typeof API_KEY_CONFIG_IDS)[number]

/** `x-scantor-scope` values (docs/api.md §1.2). */
export const OPERATION_SCOPES = ['owner', 'admin', 'public', 'node', 'worker', 'setup', 'tools', 'scriptRun'] as const
export type OperationScope = (typeof OPERATION_SCOPES)[number]

/** MCP access levels, ordered from least to most privileged (docs/mcp.md §3.2). */
export const MCP_LEVELS = ['read', 'write', 'admin'] as const
export type McpLevel = (typeof MCP_LEVELS)[number]

export const TOOL_TARGETS = ['rabbitmq', 'mongo-express', 'rustfs', 'traefik'] as const
export type ToolTarget = (typeof TOOL_TARGETS)[number]

/** The origin a request came through: SCANTOR_PUBLIC_URL or the tunnel URL (docs/architecture.md §11.9). */
export const REQUEST_ORIGINS = ['public', 'tunnel'] as const
export type RequestOrigin = (typeof REQUEST_ORIGINS)[number]

export const ORCHESTRATOR_COMPONENTS = ['api', 'ingestor', 'reconciler'] as const
export type OrchestratorComponent = (typeof ORCHESTRATOR_COMPONENTS)[number]

export const SCHEDULE_KINDS = ['template', 'custom'] as const
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number]

// ── disclaimer page and opt-outs (docs/data-model.md §4.16, §4.23, §4.24) ──

export const OPT_OUT_TARGET_KINDS = ['ip', 'cidr', 'domain', 'asn'] as const
export type OptOutTargetKind = (typeof OPT_OUT_TARGET_KINDS)[number]

export const OPT_OUT_REQUEST_STATES = ['pending', 'approved', 'rejected'] as const
export type OptOutRequestState = (typeof OPT_OUT_REQUEST_STATES)[number]

export const OPT_OUT_RESOLUTION_STATES = ['pending', 'resolved', 'failed'] as const
export type OptOutResolutionState = (typeof OPT_OUT_RESOLUTION_STATES)[number]

/** Why the resolution of a domain or AS number failed (fixed vocabulary, never upstream text). */
export const OPT_OUT_RESOLUTION_ERRORS = [
  'dnsFailed',
  'dnsTimeout',
  'asnUnreachable',
  'asnTimeout',
  'asnHttpError',
  'asnRateLimited',
  'asnInvalidResponse',
  // RIPEstat announced more than 50 000 prefixes for the AS number
  'asnTooManyPrefixes',
  // previews only: the preview job's per-run budget ran out; the next run continues
  'budgetExhausted',
] as const
export type OptOutResolutionError = (typeof OPT_OUT_RESOLUTION_ERRORS)[number]

/**
 * Why the compile left a domain or AS number out of the blocklist (`resolution.excluded`, kept apart from the failure
 * codes of `resolution.error`): beyond the prefix cap, or beyond the aggregate IPv4 or short-IPv6 caps.
 */
export const OPT_OUT_EXCLUSION_CODES = ['tooManyPrefixes', 'tooManyAddresses'] as const
export type OptOutExclusionCode = (typeof OPT_OUT_EXCLUSION_CODES)[number]

/** Why a compile kept the previous blocklist. */
export const OPT_OUT_BLOCKLIST_ERRORS = ['tooManyPrefixes', 'tooManyDomains', 'domainsTooLarge'] as const
export type OptOutBlocklistError = (typeof OPT_OUT_BLOCKLIST_ERRORS)[number]

/** The formats of an export of the opt-out list: the JSON file an import takes, or one value per line. */
export const OPT_OUT_EXPORT_FORMATS = ['json', 'text'] as const
export type OptOutExportFormat = (typeof OPT_OUT_EXPORT_FORMATS)[number]

/** What an import did to one opt-out. */
export const OPT_OUT_IMPORT_OUTCOMES = ['created', 'updated', 'unchanged'] as const
export type OptOutImportOutcome = (typeof OPT_OUT_IMPORT_OUTCOMES)[number]

/** SCANTOR_OPT_OUT_ENFORCEMENT. */
export const OPT_OUT_ENFORCEMENT_MODES = ['strict', 'bestEffort'] as const
export type OptOutEnforcementMode = (typeof OPT_OUT_ENFORCEMENT_MODES)[number]

/** `info.optOut.state` of a node report. */
export const NODE_OPT_OUT_STATES = ['applied', 'failed', 'disabled'] as const
export type NodeOptOutState = (typeof NODE_OPT_OUT_STATES)[number]

/**
 * The error codes a daemon reports in `info.optOut.error` (labels in the UI; the schema accepts any /^[a-zA-Z]{1,32}$/).
 * With state `applied`, `fetchFailed` and `tooLarge` mean "stale": the table still enforces `revision`, a newer list
 * could not be fetched or validated.
 */
export const NODE_OPT_OUT_ERRORS = [
  'noNft',
  'nftFailed',
  'bridgeNotFound',
  'noBridge',
  'invalidInput',
  'helperFailed',
  'skipped',
  'fetchFailed',
  'tooLarge',
] as const
export type NodeOptOutError = (typeof NODE_OPT_OUT_ERRORS)[number]

export const DISCLAIMER_FORMATS = ['markdown', 'html'] as const
export type DisclaimerFormat = (typeof DISCLAIMER_FORMATS)[number]

/** Outcomes of the metric scantor_opt_out_submissions_total. */
export const OPT_OUT_SUBMISSION_OUTCOMES = ['accepted', 'invalid', 'rateLimited', 'unavailable', 'refused', 'honeypot', 'inactive'] as const
export type OptOutSubmissionOutcome = (typeof OPT_OUT_SUBMISSION_OUTCOMES)[number]

export function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value)
}
