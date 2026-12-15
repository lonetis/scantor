<script setup lang="ts">
import type { NodeOverviewScan, ScantorNode } from '#shared/types/nodes'
import type { NodeAllocationRow } from '~/utils/node-allocations'

// The node allocation and scan node limit of one scan on one node, edited in place on the node canvas (docs/ui.md
// §5.15, docs/nodes.md §12.9): two numbers and save, sent as that node's entry only (`nodes: [{nodeId, workers,
// maxWorkers}]`, merged into the scan's other entries; both empty removes the entry). What the server would refuse
// shows before any request (an allocation above the limit, or above the scan's workers); its issues and errors show
// below the fields, the sum of the node allocations pointing to the scan page, where the scan is scaled. Saving toasts
// and emits the scan.
const props = defineProps<{
  scanId: string
  /** the scan's display name (stripped of escapes) */
  scanName: string
  /** the scan's workers (`settings.workers`) */
  scanWorkers: number
  node: Pick<ScantorNode, 'id' | 'name'>
  allocation: NodeOverviewScan['allocation']
}>()
const emit = defineEmits<{ saved: [scan: Scan]; close: [] }>()

const allocations = useScanNodeAllocations()
const toast = useToast()

const workers = ref<number | null>(props.allocation?.workers ?? null)
const maxWorkers = ref<number | null>(props.allocation?.maxWorkers ?? null)
const saving = ref(false)
const error = ref<string | null>(null)

const nodeName = computed(() => stripEscapes(props.node.name))
const row = computed<NodeAllocationRow>(() => ({
  key: 0,
  nodeId: props.node.id,
  workers: workers.value,
  maxWorkers: maxWorkers.value,
  nodeName: props.node.name,
}))
const removing = computed(() => workers.value === null && maxWorkers.value === null)
const unchanged = computed(() => workers.value === (props.allocation?.workers ?? null) && maxWorkers.value === (props.allocation?.maxWorkers ?? null))
/** A problem the server would refuse; an emptied entry is a removal, not a problem. */
const problem = computed(() => (removing.value ? null : (allocationRowProblems([row.value]).get(0) ?? scanWorkersProblem(workers.value, props.scanWorkers))))
const message = computed(() => problem.value ?? error.value)

// The server's answer belongs to the values that were sent.
watch([workers, maxWorkers], () => {
  error.value = null
})

async function save(): Promise<void> {
  if (problem.value || unchanged.value || saving.value) return
  saving.value = true
  error.value = null
  try {
    const saved = await allocations.update(props.scanId, { nodes: [{ nodeId: props.node.id, workers: workers.value, maxWorkers: maxWorkers.value }] })
    toast.add({
      title: removing.value ? 'Node allocation removed' : 'Node allocation saved',
      description: `${props.scanName} on ${nodeName.value}`,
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
  <form
    class="nodrag nopan space-y-1.5 rounded-lg border border-default bg-elevated/50 p-2"
    :aria-label="`Node allocation of ${scanName} on ${nodeName}`"
    @submit.prevent="save"
  >
    <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-1.5">
      <div class="min-w-0 space-y-0.5">
        <span class="block text-[11px] text-muted" aria-hidden="true">Allocated workers</span>
        <NumberInput
          :model-value="workers"
          :min="1"
          :max="100000"
          placeholder="none"
          :aria-label="`Allocated workers of ${scanName} on ${nodeName}`"
          :disabled="saving"
          size="xs"
          class="w-full"
          @update:model-value="workers = $event ?? null"
        />
      </div>
      <div class="min-w-0 space-y-0.5">
        <span class="block text-[11px] text-muted" aria-hidden="true">Scan node limit</span>
        <NumberInput
          :model-value="maxWorkers"
          :min="0"
          :max="100000"
          placeholder="no limit"
          :aria-label="`Scan node limit of ${scanName} on ${nodeName}`"
          :disabled="saving"
          size="xs"
          class="w-full"
          @update:model-value="maxWorkers = $event ?? null"
        />
      </div>
      <div class="flex items-center">
        <UTooltip :text="`Save node allocation of ${scanName}`">
          <UButton
            type="submit"
            icon="i-lucide-check"
            color="primary"
            variant="ghost"
            size="xs"
            :aria-label="`Save node allocation of ${scanName}`"
            :loading="saving"
            :disabled="Boolean(problem) || unchanged"
          />
        </UTooltip>
        <UTooltip :text="`Cancel editing the node allocation of ${scanName}`">
          <UButton
            icon="i-lucide-x"
            color="neutral"
            variant="ghost"
            size="xs"
            :aria-label="`Cancel editing the node allocation of ${scanName}`"
            :disabled="saving"
            @click="emit('close')"
          />
        </UTooltip>
      </div>
    </div>
    <p v-if="message" class="text-xs text-error" role="alert">{{ message }}</p>
    <p v-else-if="removing && allocation" class="text-[11px] text-muted">Saving without both values removes the node allocation.</p>
  </form>
</template>
