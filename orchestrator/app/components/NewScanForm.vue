<script setup lang="ts">
import { useDebounceFn } from '@vueuse/core'
import { startScanBody } from '#shared/schemas/scans'
import type { ScantorNode } from '#shared/types/nodes'
import type { PointerIssue } from '~/utils/json-pointer'
import type { NodeAllocationRow } from '~/utils/node-allocations'

// The new-scan form (docs/ui.md §5.12): revision, name and group, task and scan config (JSON-Schema forms), scaling and
// limits, the estimate with its confirmation for template schedules, then startScan. Static parts validate with
// startScanBody, configs in the browser with the revision's schemas; the server stays authoritative and its
// 422 configInvalid issues land on the config fields. The group (the space the scan lands in: the caller's personal
// space or a group) defaults to the revision's task's group, else Personal; `?group=` overrides it once. Upload fields
// offer the uploads of that space. Tasks of another user's personal space cannot be scanned (RevisionPicker says so).
// Admins also find the scan's node allocations and scan node limits at the end of the advanced settings
// (NodeAllocationsFields, sent as `nodeAllocations`; docs/nodes.md §12.9).
const props = withDefaults(defineProps<{ initialRevision?: string | null; initialGroup?: string | null }>(), { initialRevision: null, initialGroup: null })

const ESTIMATE_DEBOUNCE_MS = 500
/** The request's settings: ScanSettings without `privileged` (copied from the revision by the server). */
type SettingsInput = Omit<ScanSettings, 'privileged'>
const FALLBACK_SETTINGS: SettingsInput = {
  workers: 1,
  processes: 1,
  timeoutMs: 300_000,
  maxAttempts: 3,
  backoff: { initialMs: 5000, factor: 2, maxMs: 600_000, jitter: true },
  resources: { cpus: 1, memoryMiB: 512 },
  maxAnalysesPerProcess: 1000,
  nodeSelector: { pool: 'shared', labels: {} },
}

const api = useApi()
const { limits, loadInfo } = useInstance()
const { user, isAdmin } = useAuth()
const { account, load: loadAccount } = useCurrentUser()
const { groups, loaded: groupsLoaded } = useGroups()
const picker = useTemplateRef<{ blocked: boolean }>('picker')

/** The space of the scan: a group id, or null for the caller's personal space; always sent as startScan's `group`. */
const group = ref<string | null>(null)
/** `?group=` applies to the first revision only; afterwards a revision change resets the group to its default. */
let groupLink: string | null = props.initialGroup
/**
 * The first revision's group while its link waits for the caller's groups (a cold load renders before them, and only
 * they resolve a group name): resolved once they are loaded, unless the user chose a group or another revision meanwhile.
 */
let pendingLink: { revisionId: string; link: string; group: string | null } | null = null
/** The space upload fields list and create uploads in: the scan's group, or the caller's personal space. */
const uploadSpace = computed<SpaceOf>(() => ({ groupId: group.value, ownerId: group.value ? null : (user.value?.id ?? null) }))
/** canRunPrivileged of the target group, read with getGroup (members may read their groups). */
const groupPrivileged = ref<boolean | null>(null)
watch(group, async (id) => {
  groupPrivileged.value = null
  if (!id) return
  const loaded = await api<Group>(`/api/groups/${encodeURIComponent(id)}`, { background: true }).catch(() => null)
  if (id === group.value) groupPrivileged.value = loaded?.canRunPrivileged ?? null
})
/** Whether the scan's space may run privileged revisions; null while unknown (the server decides). */
const privilegedAllowed = computed<boolean | null>(() => (group.value ? groupPrivileged.value : (account.value?.canRunPrivileged ?? null)))
const groupText = computed(() => (group.value ? spaceLabel(group.value, groups.value) : 'personal'))

const revision = shallowRef<Revision | null>(null)
const state = reactive<{
  revision: string
  name: string | undefined
  taskConfig: Record<string, unknown>
  scanConfig: Record<string, unknown>
  settings: SettingsInput
  confirm: boolean
}>({ revision: '', name: undefined, taskConfig: {}, scanConfig: {}, settings: structuredClone(FALLBACK_SETTINGS), confirm: false })

/** The node allocations of admins (docs/ui.md §5.12 step 6) and the nodes they choose from. */
const allocationRowsModel = ref<NodeAllocationRow[]>([])
const allocationNodes = shallowRef<ScantorNode[]>([])
const loadingAllocationNodes = ref(false)
const allocationRowIssues = shallowRef<ReadonlyMap<number, string>>(new Map())
const nodeAllocations = useScanNodeAllocations()
/** Whether the node allocations can be sent: no row problem, and they fit into the runner workers. */
const allocationsValid = computed(
  () =>
    !isAdmin.value ||
    (allocationRowProblems(allocationRowsModel.value).size === 0 &&
      allocatedWorkers(filledAllocationRows(allocationRowsModel.value)) <= state.settings.workers),
)

async function loadAllocationNodes(): Promise<void> {
  loadingAllocationNodes.value = true
  try {
    allocationNodes.value = await nodeAllocations.loadNodes()
  } catch (cause) {
    console.error('[scans] loading the nodes for node allocations failed', cause)
  } finally {
    loadingAllocationNodes.value = false
  }
}

const issues = ref<PointerIssue[]>([])
const formError = ref<{ title: string, description: string } | null>(null)
const submitting = ref(false)

const estimate = shallowRef<TemplateEstimate | null>(null)
const estimating = ref(false)
const estimateError = ref<string | null>(null)
/** expectedTotal of a confirmationRequired answer of startScan (the estimate changed meanwhile) */
const confirmTotal = ref<number | null>(null)

const description = computed(() => revision.value?.description ?? null)
const scheduleKind = computed<ScheduleKind>(() => description.value?.schedule.kind ?? 'custom')
const defaults = computed<SettingsInput>(() => {
  const { privileged: _privileged, ...revisionDefaults } = structuredClone(revision.value?.settingsDefaults ?? { privileged: false })
  return { ...structuredClone(FALLBACK_SETTINGS), ...revisionDefaults, nodeSelector: { pool: 'shared', labels: {} } }
})

const nameModel = computed({
  get: () => state.name ?? '',
  set: (value: string) => (state.name = value.trim() === '' ? undefined : value),
})

/** Counts estimates; a revision change counts too, so only the answer of the latest one for this revision applies. */
let estimateGeneration = 0

watch(groupsLoaded, (isLoaded) => {
  const pending = pendingLink
  if (!isLoaded || !pending) return
  pendingLink = null
  if (revision.value?.id === pending.revisionId && group.value === pending.group) group.value = linkedGroupChoice(pending.link, groups.value, true) ?? null
})

function onRevision(next: Revision | null): void {
  // An estimate still in flight belongs to the previous revision.
  estimateGeneration++
  estimating.value = false
  revision.value = next
  state.revision = next?.id ?? ''
  pendingLink = null
  if (next) {
    const link = groupLink
    groupLink = null
    const linked = link === null ? undefined : linkedGroupChoice(link, groups.value, groupsLoaded.value)
    group.value = linked !== undefined ? linked : defaultScanGroup(next)
    if (link !== null && !groupsLoaded.value) pendingLink = { revisionId: next.id, link, group: group.value }
  }
  state.taskConfig = {}
  state.scanConfig = {}
  state.settings = structuredClone(defaults.value)
  state.confirm = false
  allocationRowsModel.value = []
  allocationRowIssues.value = new Map()
  issues.value = []
  formError.value = null
  estimate.value = null
  estimateError.value = null
  confirmTotal.value = null
}

// ── estimate (template schedules) ─────────────────────────────────────────────

async function runEstimate(): Promise<void> {
  const current = description.value
  if (!current || current.schedule.kind !== 'template' || !current.schedule.template) return
  const generation = ++estimateGeneration
  if (validateAgainstSchema(current.schemas.scanConfig, state.scanConfig).length > 0) {
    estimate.value = null
    estimateError.value = null
    estimating.value = false
    return
  }
  estimating.value = true
  const requested = JSON.stringify(state.scanConfig)
  // A newer estimate or another revision makes this answer stale, and so does a config edit not yet estimated.
  const stale = () => generation !== estimateGeneration || requested !== JSON.stringify(state.scanConfig)
  try {
    const result = await api<TemplateEstimate>(`/api/templates/${encodeURIComponent(current.schedule.template)}/estimate`, {
      method: 'POST',
      body: { scanConfig: state.scanConfig },
      toast: false,
    })
    if (stale()) return
    estimate.value = result
    estimateError.value = null
    if (!result.confirmationRequired) state.confirm = false
  } catch (cause) {
    if (stale()) return
    const error = toApiError(cause)
    estimate.value = null
    const first = errorIssues(error)[0]
    estimateError.value = first ? `${first.path || 'scan config'}: ${first.message}` : error.message
  } finally {
    if (generation === estimateGeneration) estimating.value = false
  }
}

const scheduleEstimate = useDebounceFn(() => void runEstimate(), ESTIMATE_DEBOUNCE_MS)
watch([() => JSON.stringify(state.scanConfig), () => revision.value?.id], () => {
  if (scheduleKind.value === 'template') scheduleEstimate()
})

const needsConfirmation = computed(() => estimate.value?.confirmationRequired === true || confirmTotal.value !== null)
const confirmCount = computed(() => confirmTotal.value ?? estimate.value?.expectedTotal ?? null)
const confirmLabel = computed(() => `I want to start about ${confirmCount.value === null ? 'this many' : formatCount(confirmCount.value)} analyses`)

const blocked = computed(() => picker.value?.blocked === true)
const canStart = computed(
  () =>
    revision.value !== null &&
    !blocked.value &&
    estimate.value?.tooLarge !== true &&
    (!needsConfirmation.value || state.confirm) &&
    allocationsValid.value &&
    !submitting.value,
)

// ── submit ───────────────────────────────────────────────────────────────────

/** Settings that differ from the revision's defaults (docs/ui.md §5.12 step 6). */
function changedSettings(): Record<string, unknown> | undefined {
  const base = defaults.value
  const current = state.settings
  const result: Record<string, unknown> = {}
  for (const key of ['workers', 'processes', 'timeoutMs', 'maxAttempts', 'maxAnalysesPerProcess'] as const) {
    if (current[key] !== base[key]) result[key] = current[key]
  }
  const backoff = Object.fromEntries(Object.entries(current.backoff).filter(([key, value]) => base.backoff[key as keyof Backoff] !== value))
  if (Object.keys(backoff).length > 0) result.backoff = backoff
  const resources = Object.fromEntries(Object.entries(current.resources).filter(([key, value]) => base.resources[key as keyof ProcessResources] !== value))
  if (Object.keys(resources).length > 0) result.resources = resources
  const nodeSelector: Record<string, unknown> = {}
  if (current.nodeSelector.pool !== base.nodeSelector.pool) nodeSelector.pool = current.nodeSelector.pool
  if (Object.keys(current.nodeSelector.labels).length > 0) nodeSelector.labels = current.nodeSelector.labels
  if (Object.keys(nodeSelector).length > 0) result.nodeSelector = nodeSelector
  return Object.keys(result).length > 0 ? result : undefined
}

const FORM_LEVEL_TITLES: Record<string, string> = {
  scanTooLarge: 'The scan is too large',
  privilegedNotAllowed: 'Privileged revisions need permission',
  revisionNotReady: 'The revision is not ready',
  brokerAlarm: 'The message broker is out of resources',
}

/** Validation errors without a visible field still need to be seen. */
function onFormError(event: { errors: { name?: string, message: string }[] }): void {
  const first = event.errors[0]
  if (first) formError.value = { title: 'Check the highlighted fields', description: first.name ? `${first.name}: ${first.message}` : first.message }
}

async function submit(): Promise<void> {
  if (!canStart.value) return
  submitting.value = true
  issues.value = []
  formError.value = null
  allocationRowIssues.value = new Map()
  const sentAllocations = isAdmin.value ? filledAllocationRows(allocationRowsModel.value) : []
  try {
    const settings = changedSettings()
    const scan = await api<Scan>('/api/scans', {
      method: 'POST',
      toast: false,
      body: {
        revision: state.revision,
        ...(state.name ? { name: state.name.trim() } : {}),
        taskConfig: state.taskConfig,
        scanConfig: state.scanConfig,
        ...(settings ? { settings } : {}),
        ...(sentAllocations.length > 0 ? { nodeAllocations: allocationEntries(sentAllocations) } : {}),
        ...(needsConfirmation.value ? { confirm: state.confirm } : {}),
        group: group.value,
      },
    })
    await navigateTo(`/scans/${scan.id}`)
  } catch (cause) {
    const error = toApiError(cause)
    if (error.code === 'configInvalid') {
      issues.value = errorIssues(error)
      await nextTick()
      document.querySelector('[data-config-issues] [aria-invalid="true"], [data-config-issues] [role="alert"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    } else if (error.code === 'validationFailed' && sentAllocations.length > 0) {
      const mapped = allocationIssues(errorIssues(error), sentAllocations, 'nodeAllocations')
      allocationRowIssues.value = mapped.rows
      formError.value = { title: errorTitle(error.code), description: mapped.other.length > 0 ? mapped.other.join(' ') : 'Check the node allocations.' }
    } else if (error.code === 'confirmationRequired') {
      confirmTotal.value = typeof error.details.expectedTotal === 'number' ? error.details.expectedTotal : null
      state.confirm = false
    } else {
      formError.value = { title: FORM_LEVEL_TITLES[error.code] ?? errorTitle(error.code), description: error.message }
    }
  } finally {
    submitting.value = false
  }
}

onMounted(() => {
  loadInfo().catch(() => {})
  loadAccount().catch(() => {})
})
// Admins only (listNodes is an admin route); the session may arrive after the form.
watch(
  isAdmin,
  (admin) => {
    if (admin && allocationNodes.value.length === 0) void loadAllocationNodes()
  },
  { immediate: true },
)
</script>

<template>
  <UForm :schema="startScanBody" :state="state" class="space-y-6" @submit="submit" @error="onFormError">
    <section aria-labelledby="new-scan-revision" class="space-y-2">
      <h2 id="new-scan-revision" class="section-label">1 · Revision</h2>
      <RevisionPicker ref="picker" :initial-ref="props.initialRevision ?? null" :privileged-allowed="privilegedAllowed" @change="onRevision" />
    </section>

    <template v-if="revision && description">
      <section aria-labelledby="new-scan-name" class="space-y-2">
        <h2 id="new-scan-name" class="section-label">2 · Name and group</h2>
        <UFormField label="Name" name="name" hint="optional, at most 100 characters">
          <UInput v-model="nameModel" :maxlength="100" placeholder="for example: tranco top 100k" class="w-full sm:max-w-md" />
        </UFormField>
        <GroupSelect
          v-model="group"
          help="The space the scan lives in: members of a group see and control its scans. Upload fields offer the uploads of this space."
        />
      </section>

      <section aria-labelledby="new-scan-task-config" class="space-y-2" data-config-issues>
        <h2 id="new-scan-task-config" class="section-label">3 · Task config</h2>
        <SchemaForm
          v-model="state.taskConfig"
          :schema="description.schemas.taskConfig"
          name="taskConfig"
          :upload-paths="description.uploadPaths.taskConfig"
          :upload-space="uploadSpace"
          :server-issues="issues"
        />
      </section>

      <section aria-labelledby="new-scan-scan-config" class="space-y-2" data-config-issues>
        <h2 id="new-scan-scan-config" class="section-label">4 · Scan config</h2>
        <SchemaForm
          v-model="state.scanConfig"
          :schema="description.schemas.scanConfig"
          name="scanConfig"
          :upload-paths="description.uploadPaths.scanConfig"
          :upload-space="uploadSpace"
          :server-issues="issues"
        />
      </section>

      <section aria-labelledby="new-scan-scaling" class="space-y-2">
        <h2 id="new-scan-scaling" class="section-label">5 · Scaling and limits</h2>
        <SettingsFields v-model="state.settings" :limits="limits">
          <template v-if="isAdmin" #advanced>
            <fieldset class="space-y-2 pt-4">
              <legend class="text-sm font-medium text-highlighted">Node allocations</legend>
              <p class="text-xs text-muted">
                Admins only. A node allocation keeps at least that many runners on the node (they wait for it), a scan node limit is the most runners on the
                node (0: none); the other runners float over the nodes of the node selector.
              </p>
              <NodeAllocationsFields
                v-model="allocationRowsModel"
                :nodes="allocationNodes"
                :workers="state.settings.workers"
                :selector="state.settings.nodeSelector"
                :issues="allocationRowIssues"
                :loading="loadingAllocationNodes"
              />
            </fieldset>
          </template>
        </SettingsFields>
      </section>

      <section aria-labelledby="new-scan-estimate" class="space-y-2">
        <h2 id="new-scan-estimate" class="section-label">6 · Size</h2>
        <EstimateBadge :schedule-kind="scheduleKind" :estimate="estimate" :loading="estimating" :error="estimateError" />
        <UFormField v-if="needsConfirmation" name="confirm">
          <UCheckbox v-model="state.confirm" :label="confirmLabel" :aria-label="confirmLabel" required />
        </UFormField>
      </section>

      <UAlert v-if="formError" color="error" variant="subtle" icon="i-lucide-circle-alert" :title="formError.title" :description="formError.description" />

      <div class="flex flex-wrap items-center gap-3 border-t border-default pt-4">
        <UButton type="submit" label="Start scan" aria-label="Start scan" icon="i-lucide-play" :loading="submitting" :disabled="!canStart" />
        <span class="text-xs text-muted tabular-nums">
          {{ revision.ref }} · {{ groupText }} · {{ state.settings.workers }} × {{ state.settings.processes }}
          <template v-if="estimate?.expectedTotal != null"> · {{ estimate.exact ? '' : '≈ ' }}{{ formatCount(estimate.expectedTotal) }} analyses</template>
        </span>
      </div>
    </template>
  </UForm>
</template>
