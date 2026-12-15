<script setup lang="ts">
import type { FormError } from '@nuxt/ui'
import type { UpdateScanNodeAllocationsBody } from '#shared/schemas/scans'
import type { ScantorNode } from '#shared/types/nodes'
import type { NodeAllocationRow } from '~/utils/node-allocations'

// "Node allocations" of the scan page (admins, docs/ui.md §5.13, docs/nodes.md §12.9): the scan's node allocations and
// scan node limits as rows of NodeAllocationsFields, and its runner workers, prefilled with the larger of its workers
// and the allocations' sum. Saving replaces the whole list (`replace: true`) and sets the workers in the same request
// when they changed. Errors stay inline: issues of a row at the row, the others above the buttons.
const props = defineProps<{ scan: Scan }>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ saved: [scan: Scan] }>()

const { limits, loadInfo } = useInstance()
const allocations = useScanNodeAllocations()
const toast = useToast()

const rows = ref<NodeAllocationRow[]>([])
const state = reactive({ workers: props.scan.settings.workers })
const nodes = shallowRef<ScantorNode[]>([])
const loadingNodes = ref(false)
const rowIssues = shallowRef<ReadonlyMap<number, string>>(new Map())
const error = ref<string | null>(null)
const saving = ref(false)

watch(
  open,
  async (isOpen) => {
    if (!isOpen) return
    rows.value = allocationRows(props.scan.nodeAllocations)
    state.workers = Math.max(props.scan.settings.workers, allocatedWorkers(props.scan.nodeAllocations))
    rowIssues.value = new Map()
    error.value = null
    loadInfo().catch(() => {})
    loadingNodes.value = true
    try {
      nodes.value = await allocations.loadNodes()
    } catch (cause) {
      error.value = `The nodes could not be loaded: ${errorMessage(cause)}`
    } finally {
      loadingNodes.value = false
    }
  },
  { immediate: true },
)

const allocated = computed(() => allocatedWorkers(filledAllocationRows(rows.value)))
const minWorkers = computed(() => Math.max(1, allocated.value))
const title = computed(() => `Node allocations of ${props.scan.name || shortId(props.scan.id)}`)

function validate(): FormError[] {
  if (state.workers < allocated.value) return [{ name: 'workers', message: `At least ${allocated.value}, the sum of the node allocations` }]
  return []
}

async function submit(): Promise<void> {
  if (allocationRowProblems(rows.value).size > 0) return
  const sent = filledAllocationRows(rows.value)
  const nodesBody = allocationEntries(sent)
  const body: UpdateScanNodeAllocationsBody = {}
  if (!sameAllocationEntries(nodesBody, allocationEntries(allocationRows(props.scan.nodeAllocations)))) {
    body.nodes = nodesBody
    body.replace = true
  }
  if (state.workers !== props.scan.settings.workers) body.workers = state.workers
  if (Object.keys(body).length === 0) {
    open.value = false
    return
  }
  saving.value = true
  error.value = null
  rowIssues.value = new Map()
  try {
    const saved = await allocations.update(props.scan.id, body)
    open.value = false
    toast.add({
      title: 'Node allocations saved',
      description:
        saved.nodeAllocations.length === 0
          ? `None: all ${plural(saved.settings.workers, 'worker')} float`
          : `${formatCount(allocatedWorkers(saved.nodeAllocations))} of ${plural(saved.settings.workers, 'worker')} allocated on ${plural(saved.nodeAllocations.length, 'node')}`,
      color: 'success',
      icon: 'i-lucide-check',
    })
    emit('saved', saved)
  } catch (cause) {
    const apiError = toApiError(cause)
    const issues = allocationIssues(errorIssues(apiError), sent, 'nodes')
    rowIssues.value = issues.rows
    error.value = issues.other.length > 0 ? issues.other.join(' ') : issues.rows.size > 0 ? null : apiError.message
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" :title="title" :ui="{ content: 'sm:max-w-2xl' }" :content="dialogContent">
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <UForm id="node-allocations-form" :state="state" :validate="validate" class="space-y-4" @submit="submit">
        <p class="text-sm text-muted">
          A node allocation keeps at least that many of the scan's runners on the node: they wait for it and never go elsewhere. A scan node limit is the most
          runners of the scan on the node (0: none). The other runners float over the nodes of the scan's node selector and may join an allocation's runners
          unless a limit keeps them off. Runners above a lowered limit drain like a scale-in, and so do floating runners that no longer fit when an allocation
          grows or moves. Lowering an allocation alone drains nothing: set a scan node limit to move runners off a node.
        </p>
        <NodeAllocationsFields
          v-model="rows"
          :nodes="nodes"
          :workers="state.workers"
          :selector="scan.settings.nodeSelector"
          :issues="rowIssues"
          :loading="loadingNodes"
        />
        <UFormField
          label="Runner workers"
          name="workers"
          :hint="limits ? `${minWorkers}–${limits.maxWorkersPerScan}` : undefined"
          help="The allocations take this many of the scan's runners at most."
        >
          <NumberInput v-model="state.workers" :min="minWorkers" :max="limits?.maxWorkersPerScan" class="w-40" />
        </UFormField>
        <p v-if="error" class="text-xs text-error" role="alert">{{ error }}</p>
      </UForm>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton type="submit" form="node-allocations-form" label="Save node allocations" :loading="saving" />
      </div>
    </template>
  </UModal>
</template>
