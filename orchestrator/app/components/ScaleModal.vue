<script setup lang="ts">
import { scaleScanBody } from '#shared/schemas/scans'

// Scale a scan (docs/ui.md §5.13 "Scale"): runner workers and processes per worker within the instance limits, with
// the resulting resource totals. The runner workers never go below the sum of the scan's node allocations (the server
// refuses it, docs/nodes.md §12.9).
const props = defineProps<{ scan: Scan, saving?: boolean }>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ submit: [values: { workers?: number, processes?: number }] }>()

const { limits, loadInfo } = useInstance()
const state = reactive({ workers: props.scan.settings.workers, processes: props.scan.settings.processes })

watch(open, (isOpen) => {
  if (!isOpen) return
  state.workers = props.scan.settings.workers
  state.processes = props.scan.settings.processes
  loadInfo().catch(() => {})
})

/** The fewest runner workers: the workers the node allocations keep on their nodes, at least 1. */
const minWorkers = computed(() => Math.max(1, allocatedWorkers(props.scan.nodeAllocations)))
const workersHelp = computed(() =>
  minWorkers.value > 1 ? `At least ${formatCount(minWorkers.value)}: the node allocations keep that many runners on their nodes.` : undefined,
)

const resources = computed(() => props.scan.settings.resources)
const perWorker = computed(() => `${formatCount(state.processes * resources.value.cpus)} CPUs, ${formatCount(state.processes * resources.value.memoryMiB + 256)} MiB memory`)

function submit(): void {
  const values: { workers?: number, processes?: number } = {}
  if (state.workers !== props.scan.settings.workers) values.workers = state.workers
  if (state.processes !== props.scan.settings.processes) values.processes = state.processes
  if (Object.keys(values).length === 0) {
    open.value = false
    return
  }
  emit('submit', values)
}
</script>

<template>
  <UModal v-model:open="open" title="Scale scan" :ui="{ content: 'sm:max-w-md' }" :content="dialogContent">
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <UForm id="scale-form" :schema="scaleScanBody" :state="state" class="space-y-3" @submit="submit">
        <UFormField label="Runner workers" name="workers" :hint="limits ? `${minWorkers}–${limits.maxWorkersPerScan}` : undefined" :help="workersHelp">
          <NumberInput v-model="state.workers" :min="minWorkers" :max="limits?.maxWorkersPerScan" class="w-full" />
        </UFormField>
        <UFormField label="Processes per worker" name="processes" :hint="limits ? `1–${limits.maxProcessesPerWorker}` : undefined">
          <NumberInput v-model="state.processes" :min="1" :max="limits?.maxProcessesPerWorker" class="w-full" />
        </UFormField>
        <p class="text-xs text-muted tabular-nums">
          {{ plural(state.workers * state.processes, 'concurrent analysis', 'concurrent analyses') }}; per worker {{ perWorker }}
        </p>
      </UForm>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton type="submit" form="scale-form" label="Scale scan" :loading="saving" />
      </div>
    </template>
  </UModal>
</template>
