<script setup lang="ts">
import { useNow } from '@vueuse/core'
import type { NodeMetricsWindow } from '#shared/schemas/nodes'
import type { NodeMetricsHistory, ScantorNode } from '#shared/types/nodes'

// The "Node metrics" card of the node page (docs/ui.md §5.15, docs/nodes.md §6.13), a region named by its heading: the
// state of the metrics helper, a window (the last 15 minutes up to 24 hours of getNodeMetrics) and a chart per metric
// (CPU, load, memory, disk, network, the active workers, and the CPU and memory of the node's workers) with its current
// value from the latest node metrics, the facts behind it, its peak in the window and a sparkline on the window's time
// grid, then the host's network interfaces. "Not reported by the node's daemon." without node metrics.
const props = withDefaults(
  defineProps<{
    node: Pick<ScantorNode, 'metrics' | 'activeWorkers' | 'info' | 'maxWorkers'>
    /** the window's history, null until it is loaded */
    history: NodeMetricsHistory | null
    /** the last failed read of the history */
    error?: ApiError | null
  }>(),
  { error: null },
)
const metricsWindow = defineModel<NodeMetricsWindow>('window', { required: true })

// The time grid ends with the current step; re-aligned with every answer and every 30 s.
const now = useNow({ interval: 30_000 })
const metrics = computed(() => props.node.metrics)
const slots = computed(() => (props.history ? alignMetricsHistory(props.history, now.value.getTime()) : []))
const charts = computed(() =>
  nodeMetricCharts(metrics.value, slots.value, metricsWindow.value, { active: props.node.activeWorkers, capacity: nodeCapacity(props.node) }),
)
const helper = computed(() => metricsHelperHint(metrics.value))
const interfaces = computed(() => interfaceRows(metrics.value))
const start = computed(() => metricsWindowStart(metricsWindow.value))

function valueClass(chart: MetricChart): string {
  return usageTextClass(chart.level) || 'text-highlighted'
}
</script>

<template>
  <UCard as="section" aria-labelledby="node-metrics-heading" :ui="{ body: 'p-4 sm:p-4' }" data-testid="node-metrics">
    <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
      <h2 id="node-metrics-heading" class="section-label">Node metrics</h2>
      <div class="flex flex-wrap items-center gap-3">
        <span v-if="metrics?.helper" class="flex items-center gap-1.5 text-xs text-muted">
          Metrics helper <StatusBadge kind="metricsHelper" :state="metrics.helper.state" />
        </span>
        <span v-if="metrics" class="text-xs text-muted">Sampled <RelativeTime :value="metrics.at" /></span>
        <USelect v-model="metricsWindow" :items="[...NODE_METRICS_WINDOW_ITEMS]" aria-label="Metrics window" size="xs" class="w-40" />
      </div>
    </div>
    <p v-if="!metrics" class="text-sm text-muted">Not reported by the node's daemon.</p>
    <template v-else>
      <p v-if="helper" class="mb-3 flex items-start gap-1.5 text-xs text-muted">
        <UIcon
          :name="statusMeta('metricsHelper', helper.state).icon"
          class="mt-0.5 size-3.5 shrink-0"
          :class="STATUS_TEXT_CLASS[statusMeta('metricsHelper', helper.state).color]"
          aria-hidden="true"
        />
        <span>{{ helper.text }}</span>
      </p>
      <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div v-for="chart in charts" :key="chart.key" class="min-w-0 rounded-lg border border-default bg-elevated/40 p-3" :data-metric="chart.key">
          <div class="flex items-baseline justify-between gap-2">
            <span class="section-label">{{ chart.label }}</span>
            <span v-if="chart.peak" class="truncate text-[11px] text-dimmed tabular-nums">{{ chart.peak }}</span>
          </div>
          <p class="mt-1 text-lg font-semibold tabular-nums" :class="valueClass(chart)">{{ chart.value }}</p>
          <p class="truncate text-xs text-muted tabular-nums" :title="chart.detail ?? undefined">{{ chart.detail ?? '–' }}</p>
          <MetricSparkline class="mt-2" size="lg" :series="chart.series" :max="chart.max" :label="chart.ariaLabel" />
          <div class="mt-1 flex items-center justify-between gap-2 text-[10px] text-dimmed tabular-nums" aria-hidden="true">
            <span>{{ start }}</span>
            <span v-if="chart.legend.length > 0" class="flex items-center gap-2">
              <span v-for="item in chart.legend" :key="item.label" class="flex items-center gap-1">
                <span class="h-0.5 w-2.5 rounded-full" :class="STATUS_BG_CLASS[item.tone]" />{{ item.label }}
              </span>
            </span>
            <span>now</span>
          </div>
        </div>
      </div>
      <dl v-if="interfaces.length > 0" class="mt-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 border-t border-default pt-3 text-sm">
        <template v-for="entry in interfaces" :key="entry.name">
          <dt class="font-mono text-xs text-muted">{{ entry.name }}<span v-if="entry.default" class="font-sans text-dimmed"> · default route</span></dt>
          <dd class="text-xs tabular-nums">↓ {{ entry.rx }} · ↑ {{ entry.tx }}</dd>
        </template>
      </dl>
      <p v-if="history" class="mt-3 text-[11px] text-dimmed">{{ metricsResolutionText(history) }}</p>
      <p v-if="error" class="mt-1 text-xs text-error">The history could not be loaded: {{ error.message }}</p>
    </template>
  </UCard>
</template>
