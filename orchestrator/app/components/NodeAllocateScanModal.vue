<script setup lang="ts">
import type { ScantorNode } from '#shared/types/nodes'
import type { NodeAllocationRow } from '~/utils/node-allocations'

// "Allocate scan" of a node card on the node canvas (admins, docs/ui.md §5.15, docs/nodes.md §12.9): an active scan of
// any space (searched by name), then its node allocation and scan node limit on this node, prefilled with the scan's
// entry for the node. Saving sends that node's entry only (merged into the scan's other entries; both values emptied
// remove it) and stays disabled until a value changes. A scan whose node selector excludes the node, an allocation above
// the limit and allocations above the scan's workers are explained before any request; the server's issues and errors
// stay inline.
const props = defineProps<{ node: ScantorNode | null }>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ saved: [scan: Scan] }>()

const allocations = useScanNodeAllocations()
const choices = useAllocatableScans()
const toast = useToast()

const scanId = ref<string | null>(null)
const scan = shallowRef<Scan | null>(null)
const loadingScan = ref(false)
const workers = ref<number | null>(null)
const maxWorkers = ref<number | null>(null)
const saving = ref(false)
const error = ref<string | null>(null)
/** Counts scan reads: only the latest choice's answer is applied. */
let generation = 0

const nodeName = computed(() => (props.node ? stripEscapes(props.node.name) : 'node'))
const title = computed(() => `Allocate a scan to ${nodeName.value}`)
const scanName = computed(() => (scan.value ? (scan.value.name ? stripEscapes(scan.value.name) : shortId(scan.value.id)) : ''))
/** The select's value: undefined while no scan is chosen. */
const selected = computed<string | undefined>({
  get: () => scanId.value ?? undefined,
  set: (value) => {
    scanId.value = typeof value === 'string' ? value : null
  },
})

watch(open, (isOpen) => {
  if (!isOpen) return
  generation++
  choices.reset()
  scanId.value = null
  scan.value = null
  workers.value = null
  maxWorkers.value = null
  error.value = null
  void choices.load()
})

watch(scanId, async (id) => {
  choices.keep(id)
  const read = ++generation
  scan.value = null
  error.value = null
  if (!id) return
  loadingScan.value = true
  try {
    const loaded = await allocations.loadScan(id)
    if (read !== generation) return
    scan.value = loaded
    const entry = loaded.nodeAllocations.find((item) => item.nodeId === props.node?.id)
    workers.value = entry?.workers ?? null
    maxWorkers.value = entry?.maxWorkers ?? null
  } catch (cause) {
    if (read === generation) error.value = `The scan could not be loaded: ${errorMessage(cause)}`
  } finally {
    if (read === generation) loadingScan.value = false
  }
})

// The server's answer belongs to the values that were sent.
watch([workers, maxWorkers], () => {
  error.value = null
})

/** The scan's node allocation on this node before the change. */
const current = computed(() => scan.value?.nodeAllocations.find((item) => item.nodeId === props.node?.id) ?? null)
const row = computed<NodeAllocationRow>(() => ({
  key: 0,
  nodeId: props.node?.id ?? null,
  workers: workers.value,
  maxWorkers: maxWorkers.value,
  nodeName: props.node?.name ?? null,
}))
/** Both values emptied on a node that has an entry: the entry is removed. */
const removing = computed(() => current.value !== null && workers.value === null && maxWorkers.value === null)
const unchanged = computed(() => workers.value === (current.value?.workers ?? null) && maxWorkers.value === (current.value?.maxWorkers ?? null))
const selectorMismatch = computed(() => (scan.value && props.node ? selectorProblem(props.node, scan.value.settings.nodeSelector) : null))
/** The allocations' sum after the change, against the scan's workers. */
const allocatedAfter = computed(() => (scan.value ? allocatedWorkers(scan.value.nodeAllocations) - (current.value?.workers ?? 0) + (workers.value ?? 0) : 0))

const problem = computed<string | null>(() => {
  if (!scan.value) return null
  if (selectorMismatch.value && !removing.value) return `The scan's node selector excludes ${nodeName.value} (${selectorMismatch.value}).`
  // Nothing entered yet on a node without an entry: nothing to save (the button is disabled), nothing to explain.
  if (workers.value === null && maxWorkers.value === null) return null
  const rowProblem = allocationRowProblems([row.value]).get(0)
  if (rowProblem) return `${rowProblem}.`
  if (allocatedAfter.value > scan.value.settings.workers) {
    return `The node allocations would sum to ${formatCount(allocatedAfter.value)}, more than the scan's ${plural(scan.value.settings.workers, 'worker')}.`
  }
  return null
})

const summary = computed(() => {
  const target = scan.value
  if (!target) return null
  const nodes = target.nodeAllocations.length
  const allocated = allocatedWorkers(target.nodeAllocations)
  return `${plural(target.settings.workers, 'runner worker')}; ${formatCount(allocated)} allocated on ${plural(nodes, 'node')}, ${formatCount(floatingWorkers(target.settings.workers, target.nodeAllocations))} floating.`
})

async function submit(): Promise<void> {
  const node = props.node
  const target = scan.value
  if (!node || !target || problem.value || unchanged.value) return
  saving.value = true
  error.value = null
  try {
    const saved = await allocations.update(target.id, { nodes: [{ nodeId: node.id, workers: workers.value, maxWorkers: maxWorkers.value }] })
    open.value = false
    toast.add({
      title: removing.value ? 'Node allocation removed' : 'Node allocation saved',
      description: `${saved.name ? stripEscapes(saved.name) : shortId(saved.id)} on ${nodeName.value}`,
      color: 'success',
      icon: 'i-lucide-check',
    })
    emit('saved', saved)
  } catch (cause) {
    const apiError = toApiError(cause)
    error.value = singleAllocationErrorText(errorIssues(apiError), apiError.message)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" :title="title" :ui="{ content: 'sm:max-w-lg' }" :content="dialogContent">
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <form id="node-allocate-scan-form" class="space-y-4" @submit.prevent="submit">
        <p class="text-sm text-muted">
          A node allocation keeps at least that many of the scan's runners on {{ nodeName }}: they wait for it and never go elsewhere. A scan node limit is the
          most runners of the scan on it (0: none). The scan's other node allocations stay as they are.
        </p>
        <UFormField label="Scan" help="Scans that are creating, running or paused, in every space.">
          <USelectMenu
            v-model="selected"
            v-model:search-term="choices.search.value"
            :items="choices.items.value"
            value-key="value"
            ignore-filter
            :loading="choices.loading.value"
            placeholder="Choose a scan"
            :search-input="{ placeholder: 'Search scans by name…' }"
            aria-label="Scan to allocate"
            class="w-full"
          />
        </UFormField>
        <p v-if="choices.error.value" class="text-xs text-error">Scans could not be searched: {{ choices.error.value.message }}</p>
        <USkeleton v-if="loadingScan" class="h-16 w-full" />
        <template v-else-if="scan">
          <p class="text-xs text-muted">{{ summary }}</p>
          <div class="grid gap-3 sm:grid-cols-2">
            <UFormField label="Allocated workers" help="Empty: no node allocation.">
              <NumberInput
                :model-value="workers"
                :min="1"
                :max="100000"
                placeholder="none"
                :aria-label="`Allocated workers of ${scanName} on ${nodeName}`"
                class="w-full"
                @update:model-value="workers = $event ?? null"
              />
            </UFormField>
            <UFormField label="Scan node limit" help="Empty: no limit.">
              <NumberInput
                :model-value="maxWorkers"
                :min="0"
                :max="100000"
                placeholder="no limit"
                :aria-label="`Scan node limit of ${scanName} on ${nodeName}`"
                class="w-full"
                @update:model-value="maxWorkers = $event ?? null"
              />
            </UFormField>
          </div>
          <p v-if="removing" class="text-xs text-muted">Saving without both values removes the scan's node allocation on {{ nodeName }}.</p>
        </template>
        <p v-if="problem ?? error" class="text-xs text-error" role="alert">{{ problem ?? error }}</p>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          type="submit"
          form="node-allocate-scan-form"
          label="Save node allocation"
          :loading="saving"
          :disabled="!scan || Boolean(problem) || unchanged"
        />
      </div>
    </template>
  </UModal>
</template>
