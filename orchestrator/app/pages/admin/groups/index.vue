<script setup lang="ts">
import type { GroupSummary } from '#shared/types/groups'

// Groups (docs/ui.md §5.25): search by name prefix, create (then the group page opens to add members) and delete. A
// group that still holds resources cannot be deleted (409 groupInUse with the counts); a deleted group shows
// "deleting" until its groupDelete job removed it, and offers "Resume deletion" in case its deletion stopped before the
// job started (the server resumes it, or clears the mark with 409 groupInUse). Polls every 60 s, every 10 s while a
// group is being deleted.
definePageMeta({ admin: true })
useHead({ title: 'Groups · scantor' })

const toast = useToast()
const { confirm } = useConfirm()
const { refresh: refreshGroups } = useGroups()

const search = ref('')
const groups = useAdminGroups(search)
const formOpen = ref(false)

async function onCreated(group: GroupSummary): Promise<void> {
  toast.add({ title: `Group ${group.name} created`, color: 'success', icon: 'i-lucide-check' })
  refreshGroups().catch((cause: unknown) => console.warn('[groups] reloading the groups failed', cause))
  await navigateTo(`/admin/groups/${group.id}`)
}

async function remove(group: GroupSummary): Promise<void> {
  const confirmed = await confirm(
    groupDeleteAction(group).resume
      ? resumeGroupDeletionConfirm(group.name)
      : {
          title: `Delete group ${group.name}`,
          description:
            'Members lose access at once and their editors stop; the group workspace is removed. Only an empty group can be deleted: move or delete its tasks, scripts, scans, uploads and credentials first.',
          confirmLabel: 'Delete group',
          typeToConfirm: group.name,
        },
  )
  if (!confirmed) return
  try {
    await groups.deleteGroup(group.id)
    toast.add({ title: `Group ${group.name} is being deleted`, color: 'success', icon: 'i-lucide-trash-2' })
    refreshGroups().catch((cause: unknown) => console.warn('[groups] reloading the groups failed', cause))
  } catch (cause) {
    const apiError = toApiError(cause)
    // A resumed deletion that found resources cleared the mark: show the group as active again.
    if (group.deleting) void groups.refresh()
    toast.add({
      title: apiError.code === 'groupInUse' ? `Group ${group.name} still holds resources` : errorTitle(apiError.code),
      description: apiError.code === 'groupInUse' ? `${groupUsageText(apiError.details) ?? 'Resources'} must be moved or deleted first.` : apiError.message,
      color: 'error',
      icon: 'i-lucide-circle-alert',
      actions:
        apiError.code === 'groupInUse'
          ? [{ label: 'Open group', color: 'neutral', variant: 'outline', onClick: () => void navigateTo(`/admin/groups/${group.id}`) }]
          : undefined,
    })
  }
}
</script>

<template>
  <UDashboardPanel id="admin-groups">
    <template #header>
      <UDashboardNavbar title="Groups">
        <template #leading>
          <SidebarCollapseButton />
        </template>
        <template #right>
          <RefreshButton :loading="groups.loading.value || groups.polling.value" @click="groups.refresh()" />
          <UButton label="New group" icon="i-lucide-plus" size="sm" @click="formOpen = true" />
        </template>
      </UDashboardNavbar>
      <UDashboardToolbar>
        <UInput v-model="search" icon="i-lucide-search" placeholder="Search by name" aria-label="Search groups" size="sm" class="w-full max-w-sm" />
      </UDashboardToolbar>
    </template>

    <template #body>
      <p class="max-w-3xl text-sm text-muted">
        A group shares a space: its members see and use its tasks, scripts, scans, uploads and credentials, and each member's editor shows the group workspace.
        Members address group tasks and scripts as <span class="font-mono">&lt;group&gt;/&lt;name&gt;</span>.
      </p>
      <UAlert
        v-if="groups.error.value"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        title="Groups could not be loaded"
        :description="errorMessage(groups.error.value)"
      />
      <EmptyState
        v-if="groups.loaded.value && groups.items.value.length === 0 && !search.trim()"
        icon="i-lucide-group"
        title="No groups yet"
        description="Create a group, then add members to share tasks, scripts and scans."
        action-label="New group"
        action-icon="i-lucide-plus"
        @action="formOpen = true"
      />
      <template v-else>
        <GroupTable :groups="groups.items.value" :loading="groups.loading.value && !groups.loaded.value" @delete="remove" />
        <LoadMoreButton :has-more="groups.hasMore.value" :loading="groups.loading.value" @load="groups.loadMore()" />
      </template>
      <GroupFormModal v-model:open="formOpen" :create-group="groups.createGroup" @created="onCreated" />
    </template>
  </UDashboardPanel>
</template>
