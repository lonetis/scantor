<script setup lang="ts">
import type { NodeOverviewNode, ScantorNode } from '#shared/types/nodes'

// One node on the node canvas (docs/ui.md §5.15): name with a link to the node page, state, cordon, pool, labels,
// platform and version, warnings, the worker capacity, the CPU, memory, disk and network gauges with their sparklines
// of the last 15 minutes, the state of the metrics helper when it is not ready, and the scans on the node with their
// node allocation and scan node limit (edited in place) and their workers as chips (color = worker state, a square = a
// runner, a circle = the scheduler, the tooltip with the details). The controls: "Node actions for <name>" (join
// command, token, delete), "Allocate scan", the cordon switch, "Edit node", "Edit overrides" (with the reason it is
// unavailable in its name and tooltip) and the node page; the page handles their events like the table's. Every control
// carries `nodrag` and `nopan`, the scrolling list of scans `nowheel`, so none drags the card, pans or zooms the canvas.
const props = withDefaults(defineProps<{ entry: NodeOverviewNode; cordonPending?: boolean }>(), { cordonPending: false })

const emit = defineEmits<{
  action: [action: NodeAction, node: ScantorNode]
  cordon: [node: ScantorNode, cordoned: boolean]
  overrides: [node: ScantorNode]
  allocate: [node: ScantorNode]
  allocationSaved: [scan: Scan]
}>()

/** Labels shown on the card; the rest is counted. */
const LABELS_SHOWN = 6

// A card's border follows its node's state color (utils/status.ts); literal classes for Tailwind.
const CARD_BORDER: Record<StatusColor, string> = {
  primary: 'border-default',
  secondary: 'border-default',
  success: 'border-default',
  info: 'border-default',
  warning: 'border-warning/50',
  error: 'border-error/50',
  neutral: 'border-dashed border-accented',
}

const node = computed(() => props.entry.node)
const name = computed(() => stripEscapes(node.value.name))
const stateColor = computed(() => statusMeta('node', node.value.state).color)
const capacity = computed(() => nodeCapacity(node.value))
const capacityRatio = computed(() => (capacity.value ? Math.min(1, node.value.activeWorkers / capacity.value) : null))
const warnings = computed(() => nodeWarnings(node.value))
const labels = computed(() => Object.entries(node.value.labels).map(([key, value]) => `${stripEscapes(key)}=${stripEscapes(value)}`))
const platform = computed(() => (node.value.info ? stripEscapes(`${node.value.info.os}/${node.value.info.arch}`) : null))
const version = computed(() => {
  const value = node.value.info?.version ?? node.value.instance?.version
  return value ? stripEscapes(value) : null
})
const tiles = computed(() => nodeMetricTiles(node.value.metrics, props.entry.history))
const helper = computed(() => metricsHelperHint(node.value.metrics))
const workerUsage = computed(() => workerUsageText(node.value.metrics))
const workers = computed(() => canvasWorkerGroups(props.entry))

function valueClass(tile: MetricTile): string {
  return tile.level && tile.level !== 'normal' ? STATUS_TEXT_CLASS[statusMeta('usage', tile.level).color] : 'text-highlighted'
}

function gaugeClass(tile: MetricTile): string {
  return STATUS_BG_CLASS[tile.level ? statusMeta('usage', tile.level).color : 'neutral']
}

function percent(ratio: number): string {
  return `${Math.round(Math.min(1, Math.max(0, ratio)) * 1000) / 10}%`
}

const actions = computed(() => nodeActionItems(node.value, (action) => emit('action', action, node.value), { edit: false }))
/** Why the daemon overrides cannot be edited now (utils/daemon-config.ts), null when they can. */
const overridesBlocker = computed(() => editOverridesBlocker(node.value))
/** The name and tooltip of "Edit overrides", with the reason while it is unavailable. */
const overridesName = computed(() =>
  overridesBlocker.value ? `Edit overrides of ${name.value}: ${overridesBlocker.value}` : `Edit overrides of ${name.value}`,
)

/** The scan whose node allocation on this node is being edited. */
const editing = ref<string | null>(null)

/** Whether a scan's node allocations can change (creating, running or paused). */
function allocatable(group: WorkerGroup): boolean {
  return group.scan !== null && SCAN_ACTION_STATES.scale.includes(group.scan.state)
}

function onAllocationSaved(scan: Scan): void {
  editing.value = null
  emit('allocationSaved', scan)
}

function editOverrides(): void {
  if (!overridesBlocker.value) emit('overrides', node.value)
}
</script>

<template>
  <article
    class="rounded-xl border bg-default shadow-sm"
    :class="CARD_BORDER[stateColor]"
    :style="{ width: `${CANVAS_GEOMETRY.cardWidth}px` }"
    :data-node-id="node.id"
  >
    <header class="space-y-1.5 border-b border-default px-4 pt-3 pb-2.5">
      <div class="flex items-start justify-between gap-2">
        <div class="flex min-w-0 items-center gap-1.5">
          <UIcon name="i-lucide-server" class="size-4 shrink-0 text-muted" aria-hidden="true" />
          <h2 class="min-w-0 truncate font-mono text-sm font-semibold text-highlighted">
            <NuxtLink :to="`/admin/nodes/${node.id}`" class="nodrag hover:underline">{{ name }}</NuxtLink>
          </h2>
          <UBadge v-if="node.builtIn" label="built-in" color="neutral" variant="outline" size="sm" class="shrink-0 rounded-full" />
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <StatusBadge kind="node" :state="node.state" size="sm" />
          <UBadge v-if="node.cordoned" label="cordoned" color="warning" variant="subtle" size="sm" icon="i-lucide-ban" />
          <UDropdownMenu :items="actions" :content="{ align: 'end' }">
            <UTooltip :text="`Node actions for ${name}`">
              <UButton
                icon="i-lucide-ellipsis-vertical"
                color="neutral"
                variant="ghost"
                size="xs"
                class="nodrag nopan"
                :aria-label="`Node actions for ${name}`"
              />
            </UTooltip>
          </UDropdownMenu>
        </div>
      </div>
      <p class="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted">
        <span class="inline-flex items-center gap-1"
          ><UIcon name="i-lucide-layers" class="size-3" aria-hidden="true" /><span class="sr-only">Pool</span
          ><span class="font-mono">{{ node.pool }}</span></span
        >
        <template v-if="platform"
          ><span aria-hidden="true">·</span><span class="font-mono">{{ platform }}</span></template
        >
        <template v-if="version"
          ><span aria-hidden="true">·</span><span class="truncate font-mono" :title="version">{{ version }}</span></template
        >
      </p>
      <ul v-if="labels.length > 0" class="flex flex-wrap gap-1" :aria-label="`Labels of ${name}`">
        <li v-for="label in labels.slice(0, LABELS_SHOWN)" :key="label">
          <UBadge :label="label" color="neutral" variant="soft" size="sm" class="max-w-full truncate font-mono" />
        </li>
        <li v-if="labels.length > LABELS_SHOWN" class="self-center text-[11px] text-muted">+{{ labels.length - LABELS_SHOWN }}</li>
      </ul>
    </header>

    <div class="space-y-3 px-4 py-3">
      <ul v-if="warnings.length > 0" class="space-y-1" :aria-label="`Warnings of ${name}`">
        <li v-for="warning in warnings" :key="warning" class="flex items-start gap-1.5 text-xs text-warning">
          <UIcon name="i-lucide-triangle-alert" class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{{ warning }}</span>
        </li>
      </ul>

      <div class="space-y-1.5">
        <div class="flex items-baseline justify-between gap-2">
          <span class="section-label">Workers</span>
          <span class="text-xs tabular-nums text-muted">
            <span class="font-semibold text-highlighted">{{ node.activeWorkers }}</span> / {{ capacity ?? '–' }}
            <span v-if="node.maxWorkers !== null" class="text-dimmed">· admin worker limit {{ node.maxWorkers }}</span>
          </span>
        </div>
        <div class="h-1.5 overflow-hidden rounded-full bg-accented" aria-hidden="true">
          <div
            v-if="capacityRatio !== null"
            class="h-full rounded-full bg-primary transition-[width] duration-500"
            :style="{ width: percent(capacityRatio) }"
          />
        </div>
        <p v-if="workerUsage" class="text-[11px] text-muted tabular-nums">{{ workerUsage }}</p>
      </div>

      <div v-if="tiles.length > 0" class="grid grid-cols-2 gap-2">
        <div v-for="tile in tiles" :key="tile.key" class="min-w-0 rounded-lg border border-default bg-elevated/40 px-2.5 py-2" :data-metric="tile.key">
          <div class="flex items-baseline justify-between gap-2">
            <span class="section-label">{{ tile.label }}</span>
            <span class="truncate text-xs font-semibold tabular-nums" :class="valueClass(tile)">{{ tile.value }}</span>
          </div>
          <MetricSparkline class="mt-1.5" :series="tile.series" :max="tile.max" :label="`${name}: ${tile.ariaLabel}`" />
          <div v-if="tile.ratio !== null" class="mt-1.5 h-1 overflow-hidden rounded-full bg-accented" aria-hidden="true">
            <div class="h-full rounded-full transition-[width] duration-500" :class="gaugeClass(tile)" :style="{ width: percent(tile.ratio) }" />
          </div>
          <p class="mt-1 truncate text-[11px] text-muted tabular-nums" :title="tile.detail ?? undefined">{{ tile.detail ?? '–' }}</p>
        </div>
      </div>
      <p v-else class="text-xs text-muted">No node metrics reported yet.</p>

      <p v-if="helper" class="flex items-start gap-1.5 text-xs text-muted">
        <UIcon
          :name="statusMeta('metricsHelper', helper.state).icon"
          class="mt-0.5 size-3.5 shrink-0"
          :class="STATUS_TEXT_CLASS[statusMeta('metricsHelper', helper.state).color]"
          aria-hidden="true"
        />
        <span>{{ helper.text }}</span>
      </p>

      <section class="space-y-1.5" :aria-label="`Scans on ${name}`">
        <div class="flex items-center justify-between gap-2">
          <h3 class="section-label">Scans on this node</h3>
          <UButton
            label="Allocate scan"
            icon="i-lucide-plus"
            color="neutral"
            variant="link"
            size="xs"
            class="nodrag nopan -my-1"
            :aria-label="`Allocate scan to ${name}`"
            @click="emit('allocate', node)"
          />
        </div>
        <div v-if="workers.groups.length > 0" class="nowheel max-h-72 space-y-2.5 overflow-y-auto pr-1">
          <div v-for="group in workers.groups" :key="group.scanId" class="space-y-1" :data-scan-id="group.scanId">
            <div class="flex items-center justify-between gap-2 text-xs">
              <NuxtLink :to="`/scans/${group.scanId}`" class="nodrag min-w-0 truncate font-medium hover:underline">{{ group.scanName }}</NuxtLink>
              <div class="flex shrink-0 items-center gap-0.5">
                <span class="text-[11px] text-muted tabular-nums">
                  {{ group.summary }}<template v-if="group.allocation"> · {{ group.allocation }}</template>
                </span>
                <UTooltip v-if="allocatable(group)" :text="`Edit node allocation of ${group.scanName} on ${name}`">
                  <UButton
                    icon="i-lucide-pencil"
                    color="neutral"
                    variant="ghost"
                    size="xs"
                    class="nodrag nopan -my-1"
                    :aria-label="`Edit node allocation of ${group.scanName} on ${name}`"
                    :aria-expanded="editing === group.scanId"
                    @click="editing = editing === group.scanId ? null : group.scanId"
                  />
                </UTooltip>
              </div>
            </div>
            <NodeScanAllocationEditor
              v-if="editing === group.scanId && group.scan"
              :scan-id="group.scanId"
              :scan-name="group.scanName"
              :scan-workers="group.scan.workers"
              :node="node"
              :allocation="group.scan.allocation"
              @saved="onAllocationSaved"
              @close="editing = null"
            />
            <ul
              v-if="group.chips.length > 0 || group.hidden > 0"
              class="flex flex-wrap items-center gap-1"
              :aria-label="`Workers of scan ${group.scanName} on ${name}`"
            >
              <li v-for="chip in group.chips" :key="chip.id" class="flex">
                <UTooltip :content="{ side: 'top' }" :ui="{ content: 'h-auto flex-col items-start gap-0.5 py-1.5' }">
                  <span
                    role="img"
                    :aria-label="chip.label"
                    class="block size-3"
                    :class="[STATUS_BG_CLASS[chip.color], chip.role === 'scheduler' ? 'rounded-full' : 'rounded-[3px]']"
                    :data-worker-id="chip.id"
                    :data-worker-state="chip.state"
                    :data-worker-role="chip.role"
                  />
                  <template #content>
                    <p class="font-mono font-medium">Worker {{ shortId(chip.id) }}</p>
                    <p v-for="line in chip.lines" :key="line" class="text-muted">{{ line }}</p>
                  </template>
                </UTooltip>
              </li>
              <li v-if="group.hidden > 0" class="text-[11px] text-muted tabular-nums">+{{ group.hidden }} more</li>
            </ul>
          </div>
          <p v-if="entry.workersOmitted > 0" class="text-[11px] text-muted tabular-nums">+{{ entry.workersOmitted }} more workers not listed</p>
        </div>
        <p v-else class="text-xs text-dimmed">No workers on this node.</p>
      </section>
    </div>

    <footer class="nodrag nopan flex items-center justify-between gap-2 rounded-b-xl border-t border-default bg-elevated/30 px-4 py-2">
      <USwitch
        :model-value="node.cordoned"
        label="Cordon"
        :aria-label="`Cordon ${name}`"
        size="sm"
        :loading="cordonPending"
        :disabled="cordonPending"
        @update:model-value="emit('cordon', node, $event)"
      />
      <div class="flex items-center gap-0.5">
        <UTooltip :text="`Edit node ${name}`">
          <UButton icon="i-lucide-pencil" color="neutral" variant="ghost" size="xs" :aria-label="`Edit node ${name}`" @click="emit('action', 'edit', node)" />
        </UTooltip>
        <!-- Unavailable overrides stay focusable (aria-disabled), so the tooltip and the name can say why. -->
        <UTooltip :text="overridesName">
          <UButton
            icon="i-lucide-sliders-horizontal"
            color="neutral"
            variant="ghost"
            size="xs"
            :aria-label="overridesName"
            :aria-disabled="overridesBlocker ? 'true' : undefined"
            @click="editOverrides"
          />
        </UTooltip>
        <UTooltip :text="`Open details of ${name}`">
          <UButton
            :to="`/admin/nodes/${node.id}`"
            icon="i-lucide-arrow-up-right"
            color="neutral"
            variant="ghost"
            size="xs"
            :aria-label="`Open details of ${name}`"
          />
        </UTooltip>
      </div>
    </footer>
  </article>
</template>
