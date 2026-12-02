<script setup lang="ts">
// Revision selection of the new-scan form (docs/ui.md §5.12 step 1): task (searched with listTasks?q=; group tasks are
// labelled <group>/<name>, because names repeat across spaces) → "latest" or a ready revision → getRevision, then the
// revision's group, language, schedule, privileged flag and whether the scan's space may run it. A revision of another
// user's personal task (admins list every task) is not offered: startScan refuses it (404), so the picker says why
// instead. The preselected task of `?revision=` is loaded by id, by name (the caller's personal space) or by qualified
// name `<group>/<name>`.
const props = withDefaults(defineProps<{
  /** a revision reference to preselect (`?revision=<task>@<N>`, `<task>@latest` or `<task>`; `<task>` may be qualified) */
  initialRef?: string | null
  /** whether the space the scan lands in may run privileged revisions (null: unknown, the server decides) */
  privilegedAllowed?: boolean | null
}>(), { initialRef: null, privilegedAllowed: null })
const emit = defineEmits<{ change: [revision: Revision | null] }>()

const LATEST = 'latest'
const LIST_LIMIT = 200

const api = useApi()
const { user } = useAuth()
const { search: taskSearch, tasks, loading: loadingTasks, load: loadTasks, choose: chooseTask, resolve: resolveTask } = useTaskChoices()

const revisions = shallowRef<RevisionSummary[]>([])
const revision = shallowRef<Revision | null>(null)
const taskId = ref<string | undefined>(undefined)
const revisionChoice = ref<string>(LATEST)
const loadingRevision = ref(false)
const problem = ref<string | null>(null)

const taskItems = computed(() => tasks.value.map((task) => ({ label: taskChoiceLabel(task), value: task.id, description: task.language })))
const revisionItems = computed(() => [
  { label: 'latest ready revision', value: LATEST },
  ...revisions.value.map((summary) => ({ label: `@${summary.number}`, value: String(summary.number) })),
])

function parseRef(ref: string): { task: string, revision: string } {
  const at = ref.lastIndexOf('@')
  return at > 0 ? { task: ref.slice(0, at), revision: ref.slice(at + 1) || LATEST } : { task: ref, revision: LATEST }
}

async function loadRevisions(id: string): Promise<void> {
  const page = await api<Page<RevisionSummary>>(`/api/tasks/${encodeURIComponent(id)}/revisions`, { query: { state: 'ready', limit: LIST_LIMIT } })
  if (id === taskId.value) revisions.value = page.items
}

/** Counts revision loads: only the answer to the latest choice of task and revision is applied. */
let generation = 0

async function loadRevision(): Promise<void> {
  const current = ++generation
  const id = taskId.value
  const choice = revisionChoice.value
  revision.value = null
  problem.value = null
  emit('change', null)
  if (!id) {
    loadingRevision.value = false
    return
  }
  loadingRevision.value = true
  try {
    const loaded = await api<Revision>(`/api/tasks/${encodeURIComponent(id)}/revisions/${encodeURIComponent(choice)}`, { toast: false })
    if (current !== generation) return
    const notStartable = scanStartProblem(loaded, user.value?.id)
    if (notStartable) {
      problem.value = notStartable
      return
    }
    if (loaded.state !== 'ready' || !loaded.description) {
      problem.value = `Revision @${loaded.number} is ${loaded.state}; only ready revisions can be scanned.`
      return
    }
    revision.value = loaded
    emit('change', loaded)
  } catch (cause) {
    if (current !== generation) return
    const error = toApiError(cause)
    if (error.code !== 'notFound') problem.value = error.message
    else problem.value = choice === LATEST ? 'This task has no ready revision yet. Publish one first.' : `This task has no revision @${choice}.`
  } finally {
    if (current === generation) loadingRevision.value = false
  }
}

/** The revision of `initialRef`, chosen together with its task; any other task change starts at "latest". */
let preselectedRevision: string | null = null

watch(taskId, (id) => {
  chooseTask(id)
  revisions.value = []
  revisionChoice.value = preselectedRevision ?? LATEST
  preselectedRevision = null
  if (id) loadRevisions(id).catch((cause: unknown) => console.error('[new-scan] loading the revisions failed', cause))
})
// One load per change of the task, the revision or both (a task change also resets the revision).
watch([taskId, revisionChoice], () => void loadRevision())

onMounted(async () => {
  loadTasks().catch((cause: unknown) => console.error('[new-scan] loading the tasks failed', cause))
  if (!props.initialRef) return
  const parsed = parseRef(props.initialRef)
  let task: Task
  try {
    task = await resolveTask(parsed.task)
  } catch (cause) {
    const error = toApiError(cause)
    problem.value = error.code === 'notFound' ? `Task ${parsed.task} was not found, or you cannot access it.` : error.message
    return
  }
  preselectedRevision = /^\d+$/.test(parsed.revision) ? parsed.revision : LATEST
  taskId.value = task.id
})

const blocked = computed(() => revision.value?.privileged === true && props.privilegedAllowed === false)
defineExpose({ blocked })
</script>

<template>
  <div class="space-y-3">
    <div class="grid gap-3 sm:grid-cols-2">
      <UFormField label="Task" name="revision" required>
        <USelectMenu
          v-model="taskId"
          v-model:search-term="taskSearch"
          :items="taskItems"
          value-key="value"
          ignore-filter
          :loading="loadingTasks"
          placeholder="Select a task"
          :search-input="{ placeholder: 'Search tasks…' }"
          class="w-full"
          aria-label="Task"
        />
      </UFormField>
      <UFormField label="Revision">
        <USelect v-model="revisionChoice" :items="revisionItems" :disabled="!taskId" class="w-full" aria-label="Revision" />
      </UFormField>
    </div>

    <UAlert v-if="problem" color="warning" variant="subtle" icon="i-lucide-triangle-alert" :description="problem" />
    <div v-else-if="loadingRevision" class="text-sm text-muted">Loading the revision…</div>
    <div v-else-if="revision" class="flex flex-wrap items-center gap-2 text-sm">
      <NuxtLink :to="`/tasks/${revision.taskId}/revisions/${revision.number}`" class="font-mono font-medium hover:underline">{{ revision.ref }}</NuxtLink>
      <GroupBadge v-if="revision.group" :group="revision.group" />
      <UBadge :label="revision.language ?? 'unknown'" color="neutral" variant="subtle" size="xs" />
      <UBadge
        :label="revision.description?.schedule.kind === 'template' ? `template: ${revision.description.schedule.template}` : 'custom schedule'"
        color="neutral"
        variant="subtle"
        size="xs"
      />
      <UBadge v-if="revision.privileged" label="privileged" color="warning" variant="subtle" size="xs" icon="i-lucide-shield-alert" />
      <span class="text-xs text-dimmed">published <RelativeTime :value="revision.createdAt" /></span>
    </div>
    <UAlert
      v-if="blocked"
      color="error"
      variant="subtle"
      icon="i-lucide-shield-alert"
      title="Privileged revision"
      description="This revision runs Docker-in-Docker. Starting it needs the privileged-task permission of the scan's space (your account for a personal scan, the group for a group scan), which an admin grants."
    />
  </div>
</template>
