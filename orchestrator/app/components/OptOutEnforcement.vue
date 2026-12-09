<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { OptOutBlocklist, OptOutBlocklistNode, OptOutCheck } from '#shared/types/opt-outs'
import type { OptOutActions } from '~/composables/useOptOuts'

// The enforcement tab of /admin/opt-outs (docs/ui.md §5.27, docs/api.md §4.25): the compiled blocklist (revision,
// required revision, enforcement mode, counts, compile and refresh times, a failed compile), "Refresh domains and AS
// numbers" with its job, the enforcement by node (mode-independent: bestEffort deployments still see which nodes do not
// enforce) and a check of one target against the list.
const props = withDefaults(
  defineProps<{
    blocklist: OptOutBlocklist | null | undefined
    error?: ApiError | null
    actions: Pick<OptOutActions, 'refresh' | 'check'>
  }>(),
  { error: null },
)
const emit = defineEmits<{ changed: [] }>()

const MODE_TEXT = {
  strict: 'Workers are placed only on nodes that enforce the current opt-out list, and test runs wait for the built-in node.',
  bestEffort: 'Nodes that cannot apply the opt-out list still get workers; the table shows which nodes enforce it.',
} as const

const table = useTemplateRef('table')
const getRowId = tableRowId((node: OptOutBlocklistNode) => node.id)
useTableRowIds(table, getRowId)

// ── refresh ──────────────────────────────────────────────────────────────────

const refreshing = ref(false)
const refreshError = ref<string | null>(null)
/** The job this tab started until it settles, then the active refresh job the blocklist names. */
const refreshJob = useOptOutRefreshJob(
  () => props.blocklist,
  () => emit('changed'),
)
const jobState = refreshJob.state
const jobActive = refreshJob.active

async function refresh(): Promise<void> {
  refreshing.value = true
  refreshError.value = null
  try {
    const started = await props.actions.refresh(true)
    refreshJob.follow(started.id)
  } catch (cause) {
    refreshError.value = errorMessage(cause)
  } finally {
    refreshing.value = false
  }
}

// ── check ────────────────────────────────────────────────────────────────────

const target = ref('')
const checking = ref(false)
const checkError = ref<string | null>(null)
const result = shallowRef<OptOutCheck | null>(null)

async function check(): Promise<void> {
  const value = target.value.trim()
  if (!value) return
  checking.value = true
  checkError.value = null
  try {
    result.value = await props.actions.check(value)
  } catch (cause) {
    result.value = null
    const apiError = toApiError(cause)
    const issues = errorIssues(apiError)
    checkError.value = issues.length > 0 ? issues.map((issue) => issue.message).join('; ') : errorMessage(apiError)
  } finally {
    checking.value = false
  }
}

const VIA_TEXT: Record<string, string> = {
  address: 'the address',
  prefix: 'the range',
  domainAddress: 'an address of the domain',
  asnPrefix: 'a prefix of the AS number',
  domain: 'the domain',
  asn: 'the AS number',
}

// ── nodes ────────────────────────────────────────────────────────────────────

const columns: TableColumn<OptOutBlocklistNode>[] = [
  { accessorKey: 'name', header: 'Node' },
  { id: 'state', header: 'State' },
  { accessorKey: 'enforcing', header: 'Enforcing' },
  { accessorKey: 'current', header: 'Current' },
  { id: 'revision', header: 'Revision' },
  { id: 'v4', header: 'IPv4' },
  { id: 'v6', header: 'IPv6' },
  { id: 'domains', header: 'Domains' },
  { id: 'networks', header: 'Networks' },
  { id: 'error', header: 'Error' },
]

const counts = computed(() => {
  const value = props.blocklist?.counts
  if (!value) return []
  return [
    { label: 'Opt-outs', value: formatCount(value.optOuts) },
    { label: 'IPv4 prefixes', value: formatCount(value.v4) },
    { label: 'IPv4 addresses', value: formatCount(value.ipv4Addresses) },
    { label: 'IPv6 prefixes', value: formatCount(value.v6) },
    { label: 'Domains', value: formatCount(value.domains) },
    { label: 'Excluded by a cap', value: formatCount(value.excluded), warn: value.excluded > 0 },
  ]
})
</script>

<template>
  <div class="space-y-6" data-testid="opt-out-enforcement">
    <UAlert
      v-if="error"
      color="error"
      variant="subtle"
      icon="i-lucide-circle-alert"
      title="The blocklist could not be loaded"
      :description="errorMessage(error)"
    />
    <USkeleton v-if="!blocklist && !error" class="h-40 w-full" />

    <template v-if="blocklist">
      <section class="space-y-3" aria-labelledby="opt-out-blocklist-heading">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 id="opt-out-blocklist-heading" class="section-label">Blocklist</h2>
          <div class="flex flex-wrap items-center gap-2">
            <StatusBadge v-if="jobActive" kind="job" :state="jobState" detail="refreshing" />
            <UButton
              label="Refresh domains and AS numbers"
              icon="i-lucide-refresh-cw"
              color="neutral"
              variant="outline"
              size="sm"
              :loading="refreshing"
              :disabled="jobActive"
              @click="refresh"
            />
          </div>
        </div>
        <UAlert
          v-if="refreshError"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          title="The refresh could not be started"
          :description="refreshError"
        />
        <UAlert
          v-if="blocklist.error"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          title="The last compile failed; the nodes keep the previous list"
          :description="`${blocklist.error.message} (${formatAbsoluteTime(blocklist.error.at)})`"
        />
        <p v-if="blocklist.empty" class="text-sm text-muted">The opt-out list is empty: the nodes remove their opt-out table.</p>
        <div class="grid gap-4 lg:grid-cols-2">
          <UCard :ui="{ body: 'p-4 sm:p-4' }">
            <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm">
              <dt class="text-xs text-muted">Revision</dt>
              <dd class="tabular-nums">{{ blocklist.revision }}</dd>
              <dt class="text-xs text-muted">Required revision</dt>
              <dd class="tabular-nums">{{ blocklist.requiredRevision ?? 'none (no address is opted out)' }}</dd>
              <dt class="text-xs text-muted">Enforcement</dt>
              <dd class="space-y-0.5">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium">{{ blocklist.enforcement === 'bestEffort' ? 'best effort' : 'strict' }}</span>
                  <UBadge v-if="blocklist.gating" label="placement waits for enforcing nodes" color="info" variant="subtle" size="xs" />
                </div>
                <p class="text-xs text-muted">{{ MODE_TEXT[blocklist.enforcement] ?? '' }}</p>
              </dd>
              <dt class="text-xs text-muted">Compiled</dt>
              <dd><RelativeTime :value="blocklist.compiledAt" /></dd>
              <dt class="text-xs text-muted">Domains and AS numbers refreshed</dt>
              <dd><RelativeTime :value="blocklist.refreshedAt" /></dd>
              <dt class="text-xs text-muted">Pending requests</dt>
              <dd>
                <NuxtLink to="/admin/opt-outs?tab=requests" class="tabular-nums text-primary hover:underline">{{
                  formatCount(blocklist.pendingRequests)
                }}</NuxtLink>
              </dd>
            </dl>
          </UCard>
          <UCard :ui="{ body: 'p-4 sm:p-4' }">
            <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm" aria-label="Blocklist counts">
              <template v-for="entry in counts" :key="entry.label">
                <dt class="text-xs text-muted">{{ entry.label }}</dt>
                <dd class="tabular-nums" :class="entry.warn ? 'text-warning' : ''">{{ entry.value }}</dd>
              </template>
            </dl>
            <p class="mt-2 font-mono text-xs text-dimmed break-all" :title="blocklist.sha256">sha256 {{ shortId(blocklist.sha256, 16) }}</p>
          </UCard>
        </div>
      </section>

      <section class="space-y-2" aria-labelledby="opt-out-nodes-heading">
        <h2 id="opt-out-nodes-heading" class="section-label">Enforcement by node</h2>
        <UTable
          ref="table"
          :get-row-id="getRowId"
          :data="blocklist.nodes"
          :columns="columns"
          aria-label="Opt-out enforcement by node"
          empty="No nodes."
          :ui="{ td: 'py-2 text-sm', th: 'py-2 text-xs' }"
        >
          <template #name-cell="{ row }">
            <div class="flex items-center gap-1.5">
              <NuxtLink :to="`/admin/nodes/${row.original.id}`" class="font-mono text-xs font-medium hover:underline">{{ row.original.name }}</NuxtLink>
              <UBadge v-if="row.original.builtIn" label="built-in" color="neutral" variant="outline" size="xs" class="rounded-full" />
              <StatusBadge kind="node" :state="row.original.state" />
            </div>
          </template>
          <template #state-cell="{ row }">
            <StatusBadge v-if="row.original.optOut" kind="nodeOptOut" :state="row.original.optOut.state" />
            <span v-else class="text-xs text-dimmed">–</span>
          </template>
          <template #enforcing-cell="{ row }">
            <UBadge
              :label="row.original.enforcing ? 'enforcing' : 'not enforcing'"
              :color="row.original.enforcing ? 'success' : 'error'"
              :icon="row.original.enforcing ? 'i-lucide-shield-check' : 'i-lucide-shield-alert'"
              variant="subtle"
              size="xs"
            />
          </template>
          <template #current-cell="{ row }">
            <span class="text-xs" :class="row.original.current ? '' : 'text-muted'">{{ row.original.current ? 'yes' : 'no' }}</span>
          </template>
          <template #revision-cell="{ row }">
            <span class="tabular-nums text-xs">{{ row.original.optOut?.revision ?? '–' }}</span>
          </template>
          <template #v4-cell="{ row }">
            <span class="tabular-nums text-xs">{{ row.original.optOut ? formatCount(row.original.optOut.v4) : '–' }}</span>
          </template>
          <template #v6-cell="{ row }">
            <span class="tabular-nums text-xs">{{ row.original.optOut ? formatCount(row.original.optOut.v6) : '–' }}</span>
          </template>
          <template #domains-cell="{ row }">
            <span class="tabular-nums text-xs" :title="row.original.dnsDomains !== null ? `the node resolver refuses ${row.original.dnsDomains}` : undefined">{{
              row.original.optOut ? formatCount(row.original.optOut.domains) : '–'
            }}</span>
          </template>
          <template #networks-cell="{ row }">
            <span class="font-mono text-xs">{{ row.original.optOut?.networks.length ? row.original.optOut.networks.map(stripEscapes).join(', ') : '–' }}</span>
          </template>
          <template #error-cell="{ row }">
            <span v-if="!row.original.optOut" class="text-xs text-muted">{{ NODE_OPT_OUT_MISSING_TEXT }}</span>
            <span v-else-if="row.original.optOut.error" class="text-xs" :class="row.original.optOut.state === 'failed' ? 'text-error' : 'text-warning'">{{
              nodeOptOutErrorText(row.original.optOut.error)
            }}</span>
            <span v-else class="text-xs text-dimmed">–</span>
          </template>
        </UTable>
      </section>
    </template>

    <section class="space-y-2" aria-labelledby="opt-out-check-heading">
      <h2 id="opt-out-check-heading" class="section-label">Check a target</h2>
      <form class="flex flex-wrap items-center gap-2" @submit.prevent="check">
        <UInput
          v-model="target"
          placeholder="192.0.2.10, 198.51.100.0/24, example.org or AS64500"
          aria-label="Target to check"
          autocomplete="off"
          size="sm"
          class="w-full max-w-sm font-mono"
        />
        <UButton type="submit" label="Check target" icon="i-lucide-search-check" size="sm" :loading="checking" :disabled="!target.trim()" />
      </form>
      <p v-if="checkError" class="text-xs text-error" role="alert">{{ checkError }}</p>
      <div v-if="result" class="space-y-1 text-sm" role="status">
        <p class="flex flex-wrap items-center gap-2">
          <span class="font-mono text-xs">{{ result.target.kind }} {{ stripEscapes(result.target.value) }}</span>
          <UBadge
            :label="result.covered ? 'covered' : 'not covered'"
            :color="result.covered ? 'success' : 'neutral'"
            :icon="result.covered ? 'i-lucide-shield-check' : 'i-lucide-circle-off'"
            variant="subtle"
            size="xs"
          />
          <span class="text-xs text-muted">blocklist revision {{ result.blocklistRevision }}</span>
        </p>
        <ul v-if="result.matches.length > 0" class="space-y-0.5 text-xs" aria-label="Matching opt-outs">
          <li v-for="match in result.matches" :key="`${match.optOutId}:${match.via}`">
            <span class="font-mono">{{ match.kind }} {{ stripEscapes(match.value) }}</span>
            <span class="text-muted"> through {{ VIA_TEXT[match.via] ?? match.via }}</span>
          </li>
        </ul>
        <p v-else class="text-xs text-muted">No opt-out matches it.</p>
      </div>
    </section>
  </div>
</template>
