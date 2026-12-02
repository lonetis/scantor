<script setup lang="ts">
import type { GitCredential } from '#shared/types/credentials'

// Git credentials (docs/ui.md §5.19): HTTPS tokens for git import and pull, sent only to their exact host; tokens
// are write-only. The list shows one space at a time (the group filter: Personal or one of the caller's groups,
// `?group=<id>`), because a git task may use only credentials of its own space. A group credential is usable by every
// member for the group's git tasks. Create, edit, move and delete.
useHead({ title: 'Git credentials · scantor' })

const toast = useToast()
const { groups } = useGroups()
const space = useGroupFilter({ spacesOnly: true, syncQuery: true })
const groupId = computed(() => (space.filter.value === GROUP_FILTER_PERSONAL ? null : space.filter.value))
const store = useCredentials(groupId)
const users = useUserLabels()

async function refresh(): Promise<void> {
  users.refresh()
  await store.load()
}
watch(groupId, () => void store.load())

const formOpen = ref(false)
const editing = shallowRef<GitCredential | null>(null)
const moveOpen = ref(false)
const moving = shallowRef<GitCredential | null>(null)
const spaceText = computed(() => (groupId.value ? `the group ${spaceLabel(groupId.value, groups.value)}` : 'your personal space'))

function openForm(credential: GitCredential | null): void {
  editing.value = credential
  formOpen.value = true
}

function openMove(credential: GitCredential): void {
  moving.value = credential
  moveOpen.value = true
}

function onSaved(credential: GitCredential): void {
  toast.add({ title: `Credential ${credential.name} saved`, color: 'success', icon: 'i-lucide-check' })
  // Created in another space than the one shown: show that space.
  if ((credential.groupId ?? null) !== groupId.value) space.filter.value = credential.groupId ?? GROUP_FILTER_PERSONAL
}

function onMoved(credential: GitCredential): void {
  if ((credential.groupId ?? null) !== groupId.value) store.remove(credential.id)
}

async function remove(credential: GitCredential): Promise<void> {
  try {
    await store.deleteCredential(credential.id)
    toast.add({ title: `Credential ${credential.name} deleted`, color: 'success', icon: 'i-lucide-trash-2' })
  } catch (cause) {
    console.error('[credentials] delete failed', cause)
  }
}
</script>

<template>
  <UDashboardPanel id="account-credentials">
    <template #header>
      <UDashboardNavbar title="Git credentials">
        <template #leading>
          <SidebarCollapseButton />
        </template>
        <template #right>
          <RefreshButton :loading="store.loading.value" @click="refresh()" />
          <UButton label="New credential" icon="i-lucide-plus" size="sm" @click="openForm(null)" />
        </template>
      </UDashboardNavbar>
      <UDashboardToolbar v-if="groups.length > 0 || space.active.value">
        <GroupFilter v-model="space.filter.value" spaces-only />
      </UDashboardToolbar>
    </template>

    <template #body>
      <p class="mb-4 max-w-3xl text-sm text-muted">
        Credentials let you import and pull tasks from private git repositories. A token is sent as Basic auth only to the exact
        host it was saved for and is never shown again after saving. A git task uses only credentials of its own space: a group
        credential is usable by every member of the group for the group's tasks, and its token stays write-only for them too.
      </p>
      <p class="mb-2 text-xs text-muted">Credentials of {{ spaceText }}.</p>
      <UAlert
        v-if="store.error.value"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        title="Credentials could not be loaded"
        :description="errorMessage(store.error.value)"
      />
      <CredentialsTable
        :credentials="store.credentials.value"
        :loading="store.loading.value && !store.loaded.value"
        @edit="openForm"
        @move="openMove"
        @delete="remove"
      />
      <CredentialFormModal v-model:open="formOpen" :credential="editing" :group-id="groupId" :actions="store" @saved="onSaved" />
      <MoveModal v-if="moving" v-model:open="moveOpen" kind="credential" :resource="moving" :name="moving.name" @moved="onMoved" />
    </template>
  </UDashboardPanel>
</template>
