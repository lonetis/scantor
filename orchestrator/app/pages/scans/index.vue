<script setup lang="ts">
// Scans list (docs/ui.md §5.11): state, task and group filters, the scans table with row actions (move included), "Load
// more", a 10 s poll. Filters are remembered in the UI prefs; `?task=`, `?state=` and `?group=` preselect them.
useHead({ title: 'Scans · scantor' })

const route = useRoute()
const router = useRouter()
const prefs = useUiPrefs()

// `?task=`, `?state=` and `?group=` preselect the filters (the taskInUse toast links to the active scans of a task, a
// group badge to the group's scans).
const initial = initialScanFilters(route.query, prefs.getFilters<StoredScanFilters>('scans'))
const stateFilter = ref<ScanState[]>(initial.state)
const taskFilter = ref<string | null>(initial.task)
const group = useGroupFilter({ initial: initial.group })

watch([stateFilter, taskFilter, group.filter], () => {
  prefs.setFilters('scans', { state: stateFilter.value, task: taskFilter.value, group: group.filter.value })
  // Once the filters change, the query no longer describes them; drop it so a reload shows the remembered ones.
  if (route.query.task !== undefined || route.query.state !== undefined || route.query.group !== undefined) {
    void router.replace({ query: { ...route.query, task: undefined, state: undefined, group: undefined } })
  }
}, { deep: true })

const filters = computed<ScanListFilters>(() => ({
  state: stateFilter.value,
  task: taskFilter.value,
  space: group.query.value,
}))
const scans = useScans(filters)
const users = useUserLabels()

async function refresh(): Promise<void> {
  users.refresh()
  await scans.refresh()
}

const stateItems = SCAN_STATES.map((state) => ({ label: state, value: state }))
// The task filter searches every task (listTasks?q=); the remembered or linked task is loaded so its name shows. Names
// repeat across spaces, so group tasks show as <group>/<name>.
const { search: taskSearch, tasks, load: loadTasks, choose: chooseTask, resolve: resolveTask } = useTaskChoices()
const taskItems = computed(() => [{ label: 'All tasks', value: null }, ...tasks.value.map((task) => ({ label: taskChoiceLabel(task), value: task.id }))])
watch(taskFilter, (taskId) => chooseTask(taskId))
onMounted(() => {
  loadTasks().catch((error: unknown) => console.error('[scans] loading the tasks failed', error))
  if (taskFilter.value) resolveTask(taskFilter.value).catch((error: unknown) => console.warn('[scans] the filtered task could not be loaded', error))
})

// Row actions act on the chosen scan; restart asks for the clone's name and scaling first, move for the target space.
const current = shallowRef<ScanSummary | null>(null)
const actions = useScanActions(current, { onChanged: () => void scans.refresh() })
const restartOpen = ref(false)
const moveOpen = ref(false)

async function onAction(action: ScanAction | 'move', scan: ScanSummary): Promise<void> {
  current.value = scan
  switch (action) {
    case 'pause':
      await actions.pause()
      break
    case 'resume':
      await actions.resume()
      break
    case 'cancel':
      await actions.cancel()
      break
    case 'restart':
      restartOpen.value = true
      break
    case 'move':
      moveOpen.value = true
      break
    case 'delete':
      if (await actions.remove()) await scans.refresh()
      break
    default:
      await navigateTo(`/scans/${scan.id}`)
  }
}

async function restart(values: { name?: string, settings?: { workers?: number, processes?: number } }): Promise<void> {
  if (await actions.restart(values)) restartOpen.value = false
}

const hasFilters = computed(() => stateFilter.value.length > 0 || Boolean(taskFilter.value) || group.active.value)
</script>

<template>
  <UDashboardPanel id="scans">
    <template #header>
      <UDashboardNavbar title="Scans">
        <template #leading>
          <SidebarCollapseButton />
        </template>
        <template #right>
          <RefreshButton :loading="scans.polling.value" @click="refresh()" />
          <UButton label="New scan" icon="i-lucide-play" to="/scans/new" size="sm" />
        </template>
      </UDashboardNavbar>
      <UDashboardToolbar>
        <div class="flex flex-wrap items-center gap-2 py-1">
          <USelectMenu
            v-model="stateFilter"
            :items="stateItems"
            value-key="value"
            multiple
            placeholder="All states except deleted"
            class="w-64"
            aria-label="Filter by state"
          />
          <USelectMenu
            v-model="taskFilter"
            v-model:search-term="taskSearch"
            :items="taskItems"
            value-key="value"
            ignore-filter
            placeholder="All tasks"
            :search-input="{ placeholder: 'Search tasks…' }"
            class="w-56"
            aria-label="Filter by task"
          />
          <GroupFilter v-model="group.filter.value" />
        </div>
      </UDashboardToolbar>
    </template>

    <template #body>
      <EmptyState
        v-if="scans.loaded.value && scans.items.value.length === 0 && !hasFilters"
        icon="i-lucide-radar"
        title="No scans yet"
        description="A scan runs a published task revision over many analyses."
        action-label="New scan"
        action-to="/scans/new"
        action-icon="i-lucide-play"
      />
      <template v-else>
        <ScanTable :scans="scans.items.value" :loading="scans.loading.value" @action="onAction" />
        <LoadMoreButton :has-more="scans.hasMore.value" :loading="scans.loading.value" @load="scans.loadMore()" />
      </template>
      <RestartModal v-if="current" v-model:open="restartOpen" :scan="current" :saving="actions.busy.value === 'restart'" @submit="restart" />
      <MoveModal
        v-if="current"
        v-model:open="moveOpen"
        kind="scan"
        :resource="current"
        :name="current.name || `Scan ${shortId(current.id)}`"
        @moved="scans.refresh()"
      />
    </template>
  </UDashboardPanel>
</template>
