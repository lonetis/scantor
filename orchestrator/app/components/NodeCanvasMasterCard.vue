<script setup lang="ts">
import type { NodeOverview } from '#shared/types/nodes'

// The master on the node canvas (docs/ui.md §5.15), the parent node of the built-in node's card: its version and
// health (the components and RabbitMQ's alarms), the status interval the nodes use now, the compose services of its
// Docker engine with their state, CPU and memory (a scaled service, or a leftover one-off container, repeats a name,
// so the rows are keyed by position too), and the workers of active scans that wait for placement, per scan with the
// reasons. The built-in node card is a node of its own on the canvas, drawn over the space this card keeps
// free for it on the right (`reserveHeight` follows the card's measured height).
const props = withDefaults(
  defineProps<{
    master: NodeOverview['master']
    pending: NodeOverview['pending']
    statusIntervalMs: number
    /** keep room for the built-in node card */
    hasBuiltIn: boolean
    /** the built-in node card's height */
    reserveHeight?: number
  }>(),
  { reserveHeight: 0 },
)

const g = CANVAS_GEOMETRY
const version = computed(() => stripEscapes(props.master.version))
const components = computed(() =>
  MASTER_HEALTH_COMPONENTS.map((name) => {
    const state = props.master.health.components[name]
    return { name, state, color: statusMeta('health', state).color }
  }),
)
const alarms = computed(() => props.master.health.alarms.map((alarm) => stripEscapes(alarm)))
const services = computed(
  () =>
    props.master.services?.map((service) => {
      const state = masterServiceState(service)
      return { ...service, name: stripEscapes(service.name), state: stripEscapes(state), color: statusMeta('masterService', state).color }
    }) ?? null,
)
const pendingScans = computed(() => pendingScanRows(props.pending))
</script>

<template>
  <article class="rounded-2xl border border-default bg-elevated/50 shadow-sm" :style="{ width: `${masterCardWidth(hasBuiltIn)}px` }">
    <header class="flex items-center justify-between gap-3 border-b border-default px-4" :style="{ height: `${g.masterHeaderHeight}px` }">
      <div class="flex min-w-0 items-center gap-2">
        <span class="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <UIcon name="i-lucide-server-cog" class="size-4" aria-hidden="true" />
        </span>
        <h2 class="text-sm font-semibold text-highlighted">Master</h2>
        <span class="truncate font-mono text-xs text-muted" :title="version">{{ version }}</span>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <span class="text-[11px] text-dimmed tabular-nums">{{ statusIntervalText(statusIntervalMs) }}</span>
        <StatusBadge kind="health" :state="master.health.status" size="sm" />
      </div>
    </header>

    <div class="flex items-start" :style="{ padding: `${g.masterPadding}px`, gap: `${g.masterGap}px` }">
      <div class="min-w-0 space-y-4" :style="{ width: `${g.masterInfoWidth}px` }">
        <section class="space-y-1.5" aria-label="Health of the master">
          <h3 class="section-label">Health</h3>
          <ul class="grid grid-cols-2 gap-x-3 gap-y-1">
            <li v-for="component in components" :key="component.name" class="flex items-center gap-1.5 text-xs">
              <span class="size-2 shrink-0 rounded-full" :class="STATUS_BG_CLASS[component.color]" aria-hidden="true" />
              <span class="font-mono">{{ component.name }}</span>
              <span :class="component.state === 'ok' ? 'text-muted' : STATUS_TEXT_CLASS[component.color]">{{ component.state }}</span>
            </li>
          </ul>
          <div v-if="alarms.length > 0" class="flex items-start gap-1.5 rounded-md bg-error/10 px-2 py-1.5 text-xs text-error" role="status">
            <UIcon name="i-lucide-circle-alert" class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>RabbitMQ alarms: {{ alarms.join(', ') }}</span>
          </div>
        </section>

        <section class="space-y-1.5" aria-label="Services of the master">
          <h3 class="section-label">Services</h3>
          <p v-if="services === null" class="text-xs text-muted">The master's Docker engine cannot be read.</p>
          <p v-else-if="services.length === 0" class="text-xs text-muted">No compose services found.</p>
          <ul v-else class="space-y-1">
            <li
              v-for="(service, index) in services"
              :key="`${index}-${service.name}`"
              class="grid grid-cols-[minmax(0,1fr)_auto_3.75rem_3.75rem] items-center gap-2 text-xs"
              :data-service="service.name"
            >
              <span class="flex min-w-0 items-center gap-1.5">
                <span class="size-1.5 shrink-0 rounded-full" :class="STATUS_BG_CLASS[service.color]" aria-hidden="true" />
                <span class="truncate font-mono">{{ service.name }}</span>
              </span>
              <span class="text-[11px]" :class="service.color === 'success' ? 'text-dimmed' : STATUS_TEXT_CLASS[service.color]">{{ service.state }}</span>
              <span class="text-right text-muted tabular-nums" :title="service.cpuCores === null ? undefined : `CPU of ${service.name}`">{{
                formatCores(service.cpuCores)
              }}</span>
              <span class="text-right text-muted tabular-nums" :title="service.memoryBytes === null ? undefined : `Memory of ${service.name}`">{{
                formatBytes(service.memoryBytes)
              }}</span>
            </li>
          </ul>
        </section>

        <section class="space-y-1.5" aria-label="Workers waiting for placement">
          <h3 class="section-label">Waiting for placement</h3>
          <p v-if="pending.workers === 0" class="text-xs text-muted">No worker waits for a node.</p>
          <template v-else>
            <p class="text-xs">
              <span class="font-semibold text-warning tabular-nums">{{ formatCount(pending.workers) }}</span>
              {{ pending.workers === 1 ? 'worker waits' : 'workers wait' }} for a node
            </p>
            <ul class="nowheel max-h-48 space-y-1.5 overflow-y-auto pr-1">
              <li v-for="scan in pendingScans" :key="scan.id" class="space-y-0.5 text-xs">
                <div class="flex items-baseline justify-between gap-2">
                  <NuxtLink :to="`/scans/${scan.id}`" class="nodrag min-w-0 truncate font-medium hover:underline">{{ scan.name }}</NuxtLink>
                  <span class="shrink-0 text-muted tabular-nums">{{ plural(scan.workers, 'worker') }}</span>
                </div>
                <ul class="space-y-0.5 pl-2">
                  <li
                    v-for="reason in scan.reasons"
                    :key="reason.reason"
                    class="flex items-baseline justify-between gap-2 text-[11px] text-muted"
                    :data-reason="reason.reason"
                  >
                    <span class="min-w-0">{{ reason.label }}</span>
                    <span class="shrink-0 tabular-nums">{{ formatCount(reason.count) }}</span>
                  </li>
                </ul>
              </li>
            </ul>
          </template>
        </section>
      </div>

      <!-- The built-in node card is a canvas node of its own (a child of this one), drawn over this space. -->
      <div v-if="hasBuiltIn" class="shrink-0" :style="{ width: `${g.cardWidth}px`, minHeight: `${reserveHeight}px` }" aria-hidden="true" />
    </div>
  </article>
</template>
