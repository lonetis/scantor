<script setup lang="ts" generic="T extends { id: string; groupId: string | null; ownerId: string | null }">
// Move a task, script, scan or credential into another space (docs/ui.md §5.25; moveTask, moveScript, moveScan,
// moveCredential): the caller's personal space or one of the caller's groups (admins: any group). The resource's own
// space is not selectable. What moves along and who loses access is explained per kind; errors stay inline (409
// alreadyExists, invalidState, uploadInUse). Emits the moved representation.
const props = defineProps<{
  kind: MoveKind
  /** the representation to move; the moved one (same type) is emitted */
  resource: T
  /** its display name */
  name: string
}>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ moved: [resource: T] }>()

const api = useApi()
const toast = useToast()
const { user } = useAuth()
const { groups, refresh: refreshGroups } = useGroups()

const target = ref<string | null>(null)
const saving = ref(false)
const error = ref<string | null>(null)

const kindLabel = computed(() => `${props.kind.charAt(0).toUpperCase()}${props.kind.slice(1)}`)
const actionLabel = computed(() => `Move ${props.kind}`)
const unchanged = computed(() => isCurrentSpace(props.resource, target.value, user.value?.id))
const targetLabel = computed(() => spaceLabel(target.value, groups.value))
/** The space it is in now, when the caller could pick it: a group, or the caller's own personal space. */
const currentSpace = computed(() => {
  if (props.resource.groupId) return { groupId: props.resource.groupId }
  return props.resource.ownerId === user.value?.id ? { groupId: null } : null
})
/** No other space to move to: a personal resource of a caller without groups. */
const nowhere = computed(() => currentSpace.value?.groupId === null && groups.value.length === 0)

watch(
  open,
  (isOpen) => {
    if (!isOpen) return
    error.value = null
    // Preselect a space other than the current one: personal for a group resource, else the first group.
    const firstOther = groups.value.find((group) => group.id !== props.resource.groupId)?.id ?? null
    target.value = props.resource.groupId ? null : firstOther
    refreshGroups().catch((cause: unknown) => console.warn('[move] reloading the groups failed', cause))
  },
  { immediate: true },
)

async function submit(): Promise<void> {
  if (unchanged.value || saving.value) return
  saving.value = true
  error.value = null
  const destination = targetLabel.value
  try {
    const moved = await api<T>(movePath(props.kind, props.resource.id), { method: 'POST', body: { group: target.value }, toast: false })
    open.value = false
    toast.add({ title: `${kindLabel.value} ${props.name} moved to ${destination}`, color: 'success', icon: 'i-lucide-folder-input' })
    emit('moved', moved)
  } catch (cause) {
    error.value = moveErrorMessage(props.kind, props.name, destination, toApiError(cause))
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" :title="`Move ${kind} ${name}`" :description="moveNotice(kind)" :ui="{ content: 'sm:max-w-lg' }" :content="dialogContent">
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <form id="move-form" class="space-y-3" @submit.prevent="submit">
        <GroupSelect v-model="target" label="Move to" :current="currentSpace" always-show :disabled="saving" />
        <p v-if="nowhere" class="text-xs text-warning">
          You are not a member of any group, so there is no other space to move it to. Admins add users to groups.
        </p>
        <p v-else class="text-xs text-muted">Personal is your own personal space. Members of a group, and admins, can access everything in it.</p>
        <UAlert v-if="error" color="error" variant="subtle" icon="i-lucide-circle-alert" :title="`The ${kind} could not be moved`" :description="error" />
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          type="submit"
          form="move-form"
          :label="actionLabel"
          :aria-label="actionLabel"
          icon="i-lucide-folder-input"
          :loading="saving"
          :disabled="unchanged"
        />
      </div>
    </template>
  </UModal>
</template>
