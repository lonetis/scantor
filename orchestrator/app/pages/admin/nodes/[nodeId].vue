<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { NodeMetricsWindow } from '#shared/schemas/nodes'
import type { ScantorEvent } from '#shared/types/events'
import type { ScantorNode } from '#shared/types/nodes'
import type { ScanWorker } from '#shared/types/workers'

// Node detail (docs/ui.md §5.15): every reported info field (the opt-out table with its state, or the note that the
// daemon does not report one), the lease holder, the node resolver, the node metrics with their history over a chosen
// window, the daemon configuration with its daemon overrides (edit, reset), the workers on the node and the node's
// events. Polls every 10 s while visible, the node metrics history by window (docs/ui.md §9).
definePageMeta({ admin: true })

const toast = useToast()
const { confirm } = useConfirm()

const route = useRoute()
const nodeId = computed(() => String(route.params.nodeId))
const activeOnly = ref(true)
const workerStates = computed<WorkerState[]>(() => (activeOnly.value ? [...ACTIVE_WORKER_STATES] : []))
const detail = useNode(nodeId, { workerStates })
const node = detail.node
const daemonConfig = computed(() => node.value?.daemonConfig ?? null)
const rejected = computed(() => (daemonConfig.value ? rejectedOverrides(daemonConfig.value) : []))
const editBlocker = computed(() => (node.value ? editOverridesBlocker(node.value) : null))
const resetBlocker = computed(() => (node.value ? resetOverridesBlocker(node.value) : null))
const overridesOpen = ref(false)
const resetting = ref(false)
const metricsWindow = ref<NodeMetricsWindow>(NODE_METRICS_DEFAULT_WINDOW)
const nodeMetrics = useNodeMetrics(nodeId, metricsWindow, { enabled: () => node.value !== null })

function refresh(): void {
  void detail.refresh()
  if (node.value) void nodeMetrics.refresh()
}

useHead({ title: () => `${node.value?.name ?? 'Node'} · scantor` })

const workersTable = useTemplateRef('workersTable')
const workerRowId = tableRowId((worker: ScanWorker) => worker.id)
useTableRowIds(workersTable, workerRowId)
const eventsTable = useTemplateRef('eventsTable')
const eventRowId = tableRowId((event: ScantorEvent) => event.id)
useTableRowIds(eventsTable, eventRowId)

interface InfoRow {
  label: string
  value: string
  mono?: boolean
}

const infoRows = computed<InfoRow[]>(() => {
  const current = node.value
  if (!current) return []
  const info = current.info
  const rows: InfoRow[] = [
    { label: 'Endpoint profile', value: current.endpointProfile },
    { label: 'Pool', value: current.pool, mono: true },
    { label: 'Admin worker limit', value: current.maxWorkers === null ? 'none' : String(current.maxWorkers) },
    { label: 'Token', value: current.tokenPrefix ? `${current.tokenPrefix}…` : '–', mono: true },
    { label: 'Token rotated', value: formatAbsoluteTime(current.tokenRotatedAt) || 'never' },
    { label: 'Assignments revision', value: String(current.assignmentsRev) },
  ]
  if (info) {
    rows.push(
      { label: 'Hostname', value: info.hostname || '–', mono: true },
      { label: 'Platform', value: `${info.os}/${info.arch}`, mono: true },
      { label: 'Kernel', value: info.kernel || '–', mono: true },
      { label: 'Docker', value: info.dockerVersion || '–', mono: true },
      { label: 'Daemon version', value: info.version, mono: true },
      { label: 'CPUs', value: String(info.cpus) },
      { label: 'Memory', value: formatBytes(info.memoryBytes) },
      { label: 'Free disk', value: formatBytes(info.diskFreeBytes) },
      { label: 'DinD mode', value: info.dindMode },
      { label: 'Reported max workers', value: String(info.maxWorkers) },
      { label: 'Egress deny list', value: info.egressDenyApplied ? 'applied' : 'not applied' },
      {
        label: node.value?.builtIn ? 'Test-run network' : 'Worker network',
        value: info.networkIsolated === undefined ? '–' : info.networkIsolated ? 'isolated' : 'not isolated',
      },
      { label: 'Clock offset', value: info.clockOffsetMs === undefined ? '–' : `${info.clockOffsetMs} ms` },
    )
  }
  return rows
})

/** The opt-out row of the info card: absent from a daemon that does not report it, null when its report was invalid. */
const optOut = computed(() => {
  const info = node.value?.info
  if (!info) return null
  const report = info.optOut
  const dnsText = resolverOptOutText(info.resolver?.stats)
  if (report === undefined) return { report: null, summary: NODE_OPT_OUT_MISSING_TEXT, error: null, dnsText }
  if (report === null) return { report: null, summary: 'The daemon sent an invalid opt-out report', error: null, dnsText }
  return { report, summary: nodeOptOutSummary(report), error: nodeOptOutErrorText(report.error), dnsText }
})

const leaseRows = computed<InfoRow[]>(() => {
  const instance = node.value?.instance
  if (!instance) return [{ label: 'Lease', value: 'no daemon instance holds the lease' }]
  return [
    { label: 'Instance version', value: instance.version, mono: true },
    { label: 'Instance started', value: formatAbsoluteTime(instance.startedAt) },
    { label: 'Lease renewed', value: formatAbsoluteTime(instance.lastSeenAt) },
  ]
})

function onOverridesSaved(saved: ScantorNode): void {
  toast.add({ title: `Daemon overrides of ${saved.name} saved`, color: 'success', icon: 'i-lucide-check' })
}

async function resetOverrides(): Promise<void> {
  const current = node.value
  if (!current) return
  const confirmed = await confirm({
    title: `Reset the daemon overrides of ${current.name}`,
    description:
      'Every daemon override of this node is removed and the daemon returns to its environment values; a changed resolver setting replaces the node resolver. The admin worker limit stays.',
    confirmLabel: 'Reset overrides',
    confirmColor: 'warning',
  })
  if (!confirmed) return
  resetting.value = true
  try {
    await detail.deleteNodeDaemonOverrides(current.id)
    toast.add({ title: `Daemon overrides of ${current.name} reset`, color: 'success', icon: 'i-lucide-check' })
  } catch (error) {
    console.error('[nodes] resetting the daemon overrides failed', error)
  } finally {
    resetting.value = false
  }
}

const workerColumns: TableColumn<ScanWorker>[] = [
  { accessorKey: 'id', header: 'Worker' },
  { id: 'scan', header: 'Scan' },
  { accessorKey: 'role', header: 'Role' },
  { accessorKey: 'state', header: 'State' },
  { id: 'processes', header: 'Processes' },
  { id: 'restarts', header: 'Restarts' },
  { id: 'lastExit', header: 'Last exit' },
  { accessorKey: 'createdAt', header: 'Created' },
]

const eventColumns: TableColumn<ScantorEvent>[] = [
  { accessorKey: 'at', header: 'Time' },
  { accessorKey: 'level', header: 'Level' },
  { accessorKey: 'type', header: 'Type' },
  { accessorKey: 'message', header: 'Message' },
]
</script>

<template>
  <UDashboardPanel id="admin-node">
    <template #header>
      <UDashboardNavbar :title="node?.name ?? 'Node'">
        <template #leading>
          <SidebarCollapseButton />
        </template>
        <template #title>
          <div class="flex items-center gap-2">
            <UButton to="/admin/nodes" icon="i-lucide-arrow-left" color="neutral" variant="ghost" size="xs" aria-label="Back to nodes" />
            <span class="font-mono">{{ node?.name ?? 'Node' }}</span>
            <UBadge v-if="node?.builtIn" label="built-in" color="neutral" variant="outline" size="xs" class="rounded-full" />
            <StatusBadge v-if="node" kind="node" :state="node.state" />
            <UBadge v-if="node?.cordoned" label="cordoned" color="warning" variant="subtle" size="xs" icon="i-lucide-ban" />
          </div>
        </template>
        <template #right>
          <RefreshButton :loading="detail.refreshing.value || nodeMetrics.refreshing.value" @click="refresh" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <UAlert
        v-if="detail.error.value"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        :title="detail.error.value.code === 'notFound' ? 'Node not found' : 'The node could not be loaded'"
        :description="errorMessage(detail.error.value)"
      />
      <div v-if="node" class="grid gap-4 lg:grid-cols-3">
        <UCard class="lg:col-span-2" :ui="{ body: 'p-4 sm:p-4' }">
          <p class="section-label mb-2">Info</p>
          <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
            <template v-for="row in infoRows" :key="row.label">
              <dt class="text-xs text-muted">{{ row.label }}</dt>
              <dd :class="row.mono ? 'font-mono text-xs' : ''">{{ row.value }}</dd>
            </template>
            <template v-if="optOut">
              <dt class="text-xs text-muted">Opt-out list</dt>
              <dd class="space-y-0.5">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <StatusBadge v-if="optOut.report" kind="nodeOptOut" :state="optOut.report.state" />
                  <span :class="optOut.report ? 'text-xs text-muted' : 'text-muted'">{{ optOut.summary }}</span>
                </div>
                <p v-if="optOut.error" class="text-xs" :class="optOut.report?.state === 'failed' ? 'text-error' : 'text-warning'">{{ optOut.error }}</p>
                <p v-if="optOut.dnsText" class="text-xs text-muted">Node resolver {{ optOut.dnsText }}</p>
              </dd>
            </template>
          </dl>
          <div v-if="Object.keys(node.labels).length > 0" class="mt-3 flex flex-wrap gap-1">
            <UBadge v-for="(value, key) in node.labels" :key="key" :label="`${key}=${value}`" color="neutral" variant="soft" size="xs" class="font-mono" />
          </div>
        </UCard>
        <div class="space-y-4">
          <UCard :ui="{ body: 'p-4 sm:p-4' }">
            <p class="section-label mb-2">Lease</p>
            <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
              <template v-for="row in leaseRows" :key="row.label">
                <dt class="text-xs text-muted">{{ row.label }}</dt>
                <dd :class="row.mono ? 'font-mono text-xs' : ''">{{ row.value }}</dd>
              </template>
              <dt class="text-xs text-muted">Last seen</dt>
              <dd><RelativeTime :value="node.lastSeenAt" /></dd>
              <dt class="text-xs text-muted">Active workers</dt>
              <dd class="tabular-nums">{{ node.activeWorkers }}</dd>
            </dl>
          </UCard>
          <NodeResolverCard :resolver="node.info?.resolver" />
        </div>
      </div>
      <USkeleton v-else-if="!detail.error.value" class="h-48 w-full" />

      <NodeMetricsCard v-if="node" v-model:window="metricsWindow" :node="node" :history="nodeMetrics.history.value" :error="nodeMetrics.error.value" />

      <section v-if="node" class="mt-6 space-y-2" aria-labelledby="node-daemon-config-heading" data-testid="daemon-config">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 id="node-daemon-config-heading" class="section-label">Daemon configuration</h2>
          <div class="flex items-center gap-2">
            <UTooltip :text="editBlocker ?? ''" :disabled="!editBlocker">
              <span>
                <UButton label="Edit overrides" icon="i-lucide-pencil" size="sm" :disabled="Boolean(editBlocker)" @click="overridesOpen = true" />
              </span>
            </UTooltip>
            <UTooltip :text="resetBlocker ?? ''" :disabled="!resetBlocker">
              <span>
                <UButton
                  label="Reset overrides"
                  icon="i-lucide-rotate-ccw"
                  color="neutral"
                  variant="outline"
                  size="sm"
                  :loading="resetting"
                  :disabled="Boolean(resetBlocker)"
                  @click="resetOverrides"
                />
              </span>
            </UTooltip>
          </div>
        </div>
        <p class="text-xs text-muted">Overrides last until the daemon restarts. The admin worker limit is separate and persistent.</p>
        <template v-if="daemonConfig">
          <p class="flex flex-wrap gap-x-1 text-xs text-muted">
            <span>Reported <RelativeTime :value="daemonConfig.reportedAt" /></span>
            <span v-if="daemonConfig.overriddenAt">· overrides changed <RelativeTime :value="daemonConfig.overriddenAt" /></span>
            <span v-if="daemonConfig.overriddenBy" class="inline-flex items-center gap-1" data-testid="daemon-overrides-by">
              by <IdChip :id="daemonConfig.overriddenBy" :copy-label="`Copy id of admin ${daemonConfig.overriddenBy}`" />
            </span>
          </p>
          <UAlert
            v-if="daemonConfig.pending"
            color="info"
            variant="subtle"
            icon="i-lucide-loader-circle"
            title="Overrides pending"
            :description="`The daemon has not applied the latest overrides yet (revision ${daemonConfig.overridesRev}, applied ${daemonConfig.appliedOverridesRev}).`"
          />
          <UAlert v-if="rejected.length > 0" color="error" variant="subtle" icon="i-lucide-circle-alert" title="The daemon rejected overrides">
            <template #description>
              <ul class="list-inside list-disc">
                <li v-for="entry in rejected" :key="entry.key">{{ entry.label }}: {{ entry.message }}</li>
              </ul>
            </template>
          </UAlert>
          <UAlert v-if="daemonConfig.warnings.length > 0" color="warning" variant="subtle" icon="i-lucide-triangle-alert" title="Configuration warnings">
            <template #description>
              <ul class="list-inside list-disc">
                <li v-for="(warning, index) in daemonConfig.warnings" :key="index">{{ stripEscapes(warning) }}</li>
              </ul>
            </template>
          </UAlert>
          <NodeDaemonConfigTable :config="daemonConfig" />
        </template>
        <p v-else class="text-sm text-muted">{{ DAEMON_CONFIG_MISSING_TEXT }}.</p>
      </section>

      <section v-if="node" class="mt-6 space-y-2" aria-labelledby="node-workers-heading">
        <div class="flex items-center justify-between gap-2">
          <h2 id="node-workers-heading" class="section-label">Workers on this node</h2>
          <USwitch v-model="activeOnly" label="Active only" size="sm" />
        </div>
        <UTable
          ref="workersTable"
          :get-row-id="workerRowId"
          :data="detail.workers.items.value"
          :columns="workerColumns"
          :loading="detail.workers.loading.value && !detail.workers.loaded.value"
          aria-label="Workers on this node"
          empty="No workers on this node."
          :ui="{ td: 'py-2 text-sm', th: 'py-2 text-xs' }"
        >
          <template #id-cell="{ row }">
            <IdChip :id="row.original.id" :copy-label="`Copy id of worker ${row.original.id}`" />
          </template>
          <template #scan-cell="{ row }">
            <NuxtLink :to="`/scans/${row.original.scanId}`" class="hover:underline">{{ row.original.scan.name || shortId(row.original.scanId) }}</NuxtLink>
          </template>
          <template #role-cell="{ row }">
            <UBadge :label="row.original.role" color="neutral" variant="soft" size="xs" />
          </template>
          <template #state-cell="{ row }">
            <StatusBadge kind="worker" :state="row.original.state" :detail="row.original.stateReason ? stripEscapes(row.original.stateReason.message) : null" />
          </template>
          <template #processes-cell="{ row }">
            <span class="tabular-nums text-xs" title="desired / applied / running">
              {{ row.original.processes.desired }} / {{ row.original.processes.applied ?? '–' }} / {{ row.original.processes.running ?? '–' }}
            </span>
          </template>
          <template #restarts-cell="{ row }">
            <span class="tabular-nums">{{ row.original.container?.restarts ?? 0 }}</span>
          </template>
          <template #lastExit-cell="{ row }">
            <span v-if="row.original.container?.lastExit" class="flex items-center gap-1 text-xs">
              <span class="font-mono">{{ row.original.container.lastExit.exitCode }}</span>
              <UBadge v-if="row.original.container.lastExit.oomKilled" label="OOM" color="error" variant="subtle" size="xs" />
            </span>
            <span v-else class="text-xs text-dimmed">–</span>
          </template>
          <template #createdAt-cell="{ row }">
            <RelativeTime :value="row.original.createdAt" />
          </template>
        </UTable>
        <LoadMoreButton :has-more="detail.workers.hasMore.value" :loading="detail.workers.loading.value" @load="detail.workers.loadMore()" />
      </section>

      <section v-if="node" class="mt-6 space-y-2" aria-labelledby="node-events-heading">
        <h2 id="node-events-heading" class="section-label">Events</h2>
        <UTable
          ref="eventsTable"
          :get-row-id="eventRowId"
          :data="detail.events.items.value"
          :columns="eventColumns"
          :loading="detail.events.loading.value && !detail.events.loaded.value"
          aria-label="Node events"
          empty="No events for this node."
          :ui="{ td: 'py-2 text-sm', th: 'py-2 text-xs' }"
        >
          <template #at-cell="{ row }">
            <RelativeTime :value="row.original.at" />
          </template>
          <template #level-cell="{ row }">
            <StatusBadge kind="eventLevel" :state="row.original.level" />
          </template>
          <template #type-cell="{ row }">
            <span class="font-mono text-xs">{{ row.original.type }}</span>
          </template>
          <template #message-cell="{ row }">
            <span class="whitespace-pre-wrap break-words">{{ stripEscapes(row.original.message) }}</span>
          </template>
        </UTable>
        <LoadMoreButton :has-more="detail.events.hasMore.value" :loading="detail.events.loading.value" @load="detail.events.loadMore()" />
      </section>

      <NodeDaemonOverridesModal v-model:open="overridesOpen" :node="node" :actions="detail" @saved="onOverridesSaved" />
    </template>
  </UDashboardPanel>
</template>
