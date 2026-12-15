<script setup lang="ts">
import { NODE_ALLOCATIONS_MAX } from '#shared/schemas/scans'
import type { NodeSelector } from '#shared/types/common'
import type { ScantorNode } from '#shared/types/nodes'
import type { NodeAllocationRow } from '~/utils/node-allocations'

// The node allocations and scan node limits of a scan (admins, docs/ui.md §5.12, §5.13; docs/nodes.md §12.9): one row
// per node with its node allocation (runners kept on the node) and its scan node limit (at most that many of the scan's
// runners on it), the sum against the scan's workers and the floating rest. Nodes the scan's node selector excludes
// cannot be chosen. Problems the server would refuse show at their row, and so do the issues of a 400 answer (`issues`).
const props = withDefaults(
  defineProps<{
    nodes: readonly ScantorNode[]
    /** the scan's runner workers */
    workers: number
    selector: NodeSelector
    /** server issues by row key */
    issues?: ReadonlyMap<number, string>
    loading?: boolean
    disabled?: boolean
  }>(),
  { issues: () => new Map(), loading: false, disabled: false },
)
const rows = defineModel<NodeAllocationRow[]>({ required: true })

const problems = computed(() => allocationRowProblems(rows.value))
const allocated = computed(() => allocatedWorkers(filledAllocationRows(rows.value)))
const overAllocated = computed(() => allocated.value > props.workers)

function nameOf(row: NodeAllocationRow, index: number): string {
  return allocationRowName(row, index, props.nodes)
}

function update(key: number, change: Partial<Omit<NodeAllocationRow, 'key'>>): void {
  rows.value = rows.value.map((row) => (row.key === key ? { ...row, ...change } : row))
}

function setNode(key: number, nodeId: unknown): void {
  const node = props.nodes.find((item) => item.id === nodeId)
  update(key, { nodeId: typeof nodeId === 'string' ? nodeId : null, nodeName: node?.name ?? null })
}

function add(): void {
  rows.value = [...rows.value, newAllocationRow()]
}

function remove(key: number): void {
  rows.value = rows.value.filter((row) => row.key !== key)
}
</script>

<template>
  <div class="space-y-2">
    <div v-if="rows.length > 0" class="hidden grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto] gap-1.5 text-xs text-muted sm:grid" aria-hidden="true">
      <span>Node</span>
      <span>Allocated workers</span>
      <span>Scan node limit</span>
      <span class="w-6" />
    </div>
    <div v-for="(row, index) in rows" :key="row.key" class="space-y-0.5">
      <div class="grid grid-cols-1 items-center gap-1.5 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
        <USelectMenu
          :model-value="row.nodeId ?? undefined"
          :items="allocationNodeChoices(nodes, selector, rows, row)"
          value-key="value"
          :loading="loading"
          :disabled="disabled"
          :search-input="nodes.length >= 8 ? { placeholder: 'Search nodes…' } : false"
          placeholder="Choose a node"
          :aria-label="`Node of node allocation ${index + 1}`"
          size="sm"
          class="w-full"
          @update:model-value="setNode(row.key, $event)"
        />
        <NumberInput
          :model-value="row.workers"
          :min="1"
          :max="100000"
          placeholder="none"
          :aria-label="`Allocated workers on ${nameOf(row, index)}`"
          :disabled="disabled"
          size="sm"
          class="w-full"
          @update:model-value="update(row.key, { workers: $event ?? null })"
        />
        <NumberInput
          :model-value="row.maxWorkers"
          :min="0"
          :max="100000"
          placeholder="no limit"
          :aria-label="`Scan node limit on ${nameOf(row, index)}`"
          :disabled="disabled"
          size="sm"
          class="w-full"
          @update:model-value="update(row.key, { maxWorkers: $event ?? null })"
        />
        <UTooltip :text="`Remove node allocation of ${nameOf(row, index)}`">
          <UButton
            icon="i-lucide-x"
            color="neutral"
            variant="ghost"
            size="xs"
            :aria-label="`Remove node allocation of ${nameOf(row, index)}`"
            :disabled="disabled"
            @click="remove(row.key)"
          />
        </UTooltip>
      </div>
      <p v-if="problems.get(row.key) ?? issues.get(row.key)" class="text-xs text-error">{{ problems.get(row.key) ?? issues.get(row.key) }}</p>
    </div>
    <div class="flex flex-wrap items-center gap-3">
      <UButton
        label="Add node allocation"
        icon="i-lucide-plus"
        color="neutral"
        variant="link"
        size="xs"
        :disabled="disabled || rows.length >= NODE_ALLOCATIONS_MAX"
        @click="add"
      />
      <span class="text-xs tabular-nums" :class="overAllocated ? 'text-error' : 'text-muted'">
        {{ formatCount(allocated) }} of {{ plural(workers, 'worker') }} allocated;
        {{ formatCount(floatingWorkers(workers, filledAllocationRows(rows))) }} floating
      </span>
    </div>
    <p v-if="overAllocated" class="text-xs text-error">The allocations sum to more than the scan's workers.</p>
  </div>
</template>
