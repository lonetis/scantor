<script setup lang="ts">
import type { GroupMember } from '#shared/types/groups'
import { GROUP_DESCRIPTION_MAX_LENGTH } from '#shared/schemas/groups'
import type { UpdateGroupBody } from '#shared/schemas/groups'

// Group detail (docs/ui.md §5.25): the settings of the group space (description, privileged-task permission, worker
// limit; the name never changes), its resources with links to the filtered lists, the members with "Add member" (a
// user search) and a two-step remove, and "Delete group", which is disabled while the space holds resources. A group
// marked for deletion is read-only (the server refuses changes) and offers "Resume deletion" instead: the server
// answers with its running deletion, resumes one that stopped before its job started, or clears the mark with 409
// groupInUse when the group still holds resources. Polls every 10 s while visible.
definePageMeta({ admin: true })

const route = useRoute()
const toast = useToast()
const { confirm } = useConfirm()
const { refresh: refreshGroups } = useGroups()

const groupId = computed(() => String(route.params.groupId))
const detail = useGroup(groupId)
const group = detail.group
/** Marked for deletion: settings and members are read-only, Delete becomes "Resume deletion". */
const marked = computed(() => group.value?.deleting === true)

useHead({ title: () => `${group.value?.name ?? 'Group'} · scantor` })

// ── settings ─────────────────────────────────────────────────────────────────

const settings = reactive<{ description: string; canRunPrivileged: boolean; maxWorkers: number }>({ description: '', canRunPrivileged: false, maxWorkers: 0 })
const settingsFor = ref<string | null>(null)
const saving = ref(false)
const settingsError = ref<string | null>(null)

// Fill the form once per group, so a poll never overwrites what the admin is typing.
watch(
  group,
  (current) => {
    if (!current || settingsFor.value === current.id) return
    settingsFor.value = current.id
    Object.assign(settings, { description: current.description ?? '', canRunPrivileged: current.canRunPrivileged, maxWorkers: current.maxWorkers })
  },
  { immediate: true },
)

const changes = computed<UpdateGroupBody>(() => {
  const current = group.value
  if (!current) return {}
  const body: UpdateGroupBody = {}
  const description = settings.description.trim()
  if (description !== (current.description ?? '')) body.description = description === '' ? null : description
  if (settings.canRunPrivileged !== current.canRunPrivileged) body.canRunPrivileged = settings.canRunPrivileged
  if (settings.maxWorkers !== current.maxWorkers) body.maxWorkers = settings.maxWorkers
  return body
})
const dirty = computed(() => Object.keys(changes.value).length > 0)

async function saveSettings(): Promise<void> {
  if (!dirty.value || marked.value) return
  saving.value = true
  settingsError.value = null
  try {
    const saved = await detail.updateGroup(changes.value)
    Object.assign(settings, { description: saved.description ?? '', canRunPrivileged: saved.canRunPrivileged, maxWorkers: saved.maxWorkers })
    toast.add({ title: `Group ${saved.name} saved`, color: 'success', icon: 'i-lucide-check' })
  } catch (cause) {
    settingsError.value = errorMessage(cause)
  } finally {
    saving.value = false
  }
}

// ── members ──────────────────────────────────────────────────────────────────

const newMember = ref<string | undefined>(undefined)
const adding = ref(false)
const memberError = ref<string | null>(null)
const removing = ref<string | null>(null)
const memberIds = computed(() => group.value?.members.map((member) => member.id) ?? [])

async function addMember(): Promise<void> {
  if (!newMember.value || marked.value) return
  adding.value = true
  memberError.value = null
  try {
    const saved = await detail.addMember(newMember.value)
    const added = saved.members.find((member) => member.id === newMember.value)
    toast.add({ title: `${added?.email ?? added?.name ?? 'The user'} added to ${saved.name}`, color: 'success', icon: 'i-lucide-user-plus' })
    newMember.value = undefined
  } catch (cause) {
    memberError.value = errorMessage(cause)
  } finally {
    adding.value = false
  }
}

async function removeMember(member: GroupMember): Promise<void> {
  const current = group.value
  if (!current) return
  removing.value = member.id
  memberError.value = null
  try {
    await detail.removeMember(member.id)
    toast.add({ title: `${member.email ?? member.name} removed from ${current.name}`, color: 'success', icon: 'i-lucide-user-minus' })
  } catch (cause) {
    memberError.value = errorMessage(cause)
  } finally {
    removing.value = null
  }
}

// ── resources and delete ─────────────────────────────────────────────────────

const resourceLinks = computed(() => {
  const current = group.value
  if (!current?.usage) return []
  return [
    { label: 'Tasks', count: current.usage.tasks, to: groupListLink('tasks', current.id) },
    { label: 'Scripts', count: current.usage.scripts, to: groupListLink('scripts', current.id) },
    { label: 'Scans', count: current.usage.scans, to: groupListLink('scans', current.id) },
    { label: 'Credentials', count: current.usage.credentials, to: groupListLink('credentials', current.id) },
    { label: 'Uploads', count: current.usage.uploads, to: null },
  ]
})
const inUse = computed(() => groupInUse(group.value?.usage))
const deleteAction = computed(() => groupDeleteAction({ deleting: marked.value, usage: group.value?.usage }))
const deleteHint = computed(() => {
  if (deleteAction.value.resume) return 'Resume the deletion, or clear the mark if the group still holds resources'
  return deleteAction.value.disabled ? "Move or delete the group's resources first" : 'Delete group'
})
const deleting = ref(false)

async function remove(): Promise<void> {
  const current = group.value
  const action = deleteAction.value
  if (!current || action.disabled) return
  const confirmed = await confirm(
    action.resume
      ? resumeGroupDeletionConfirm(current.name)
      : {
          title: `Delete group ${current.name}`,
          description: 'Members lose access at once and their editors stop; the group workspace is removed. This cannot be undone.',
          confirmLabel: 'Delete group',
          typeToConfirm: current.name,
        },
  )
  if (!confirmed) return
  deleting.value = true
  try {
    await detail.deleteGroup()
    toast.add({ title: `Group ${current.name} is being deleted`, color: 'success', icon: 'i-lucide-trash-2' })
    refreshGroups().catch((cause: unknown) => console.warn('[groups] reloading the groups failed', cause))
    await navigateTo('/admin/groups')
  } catch (cause) {
    const apiError = toApiError(cause)
    toast.add({
      title: apiError.code === 'groupInUse' ? `Group ${current.name} still holds resources` : errorTitle(apiError.code),
      description: apiError.code === 'groupInUse' ? `${groupUsageText(apiError.details) ?? 'Resources'} must be moved or deleted first.` : apiError.message,
      color: 'error',
      icon: 'i-lucide-circle-alert',
    })
    void detail.refresh()
  } finally {
    deleting.value = false
  }
}
</script>

<template>
  <UDashboardPanel id="admin-group">
    <template #header>
      <UDashboardNavbar :title="group?.name ?? 'Group'">
        <template #leading>
          <SidebarCollapseButton />
        </template>
        <template #title>
          <div class="flex items-center gap-2">
            <UButton to="/admin/groups" icon="i-lucide-arrow-left" color="neutral" variant="ghost" size="xs" aria-label="Back to groups" />
            <span class="font-mono">{{ group?.name ?? 'Group' }}</span>
            <IdChip v-if="group" :id="group.id" copy-label="Copy group id" />
            <UBadge v-if="group" :label="plural(group.memberCount, 'member')" color="neutral" variant="soft" size="xs" />
          </div>
        </template>
        <template #right>
          <RefreshButton :loading="detail.refreshing.value" @click="detail.refresh()" />
          <UTooltip v-if="group" :text="deleteHint">
            <span>
              <UButton
                :label="deleteAction.label"
                :aria-label="deleteAction.label"
                icon="i-lucide-trash-2"
                size="sm"
                color="error"
                variant="ghost"
                :loading="deleting"
                :disabled="deleteAction.disabled"
                @click="remove"
              />
            </span>
          </UTooltip>
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <EmptyState
        v-if="detail.error.value && !group"
        icon="i-lucide-group"
        :title="detail.error.value.code === 'notFound' ? 'Group not found' : 'The group could not be loaded'"
        :description="detail.error.value.code === 'notFound' ? 'It does not exist.' : errorMessage(detail.error.value)"
        action-label="All groups"
        action-to="/admin/groups"
      />
      <USkeleton v-else-if="!group" class="h-48 w-full" />

      <div v-else class="space-y-6">
        <UAlert
          v-if="marked"
          color="warning"
          variant="subtle"
          icon="i-lucide-loader-circle"
          title="This group is being deleted"
          description="Its members have no access, and its settings and members cannot change. If the deletion does not finish, Resume deletion deletes the group once it holds nothing, or clears the mark while it still holds resources."
        />
        <div class="grid gap-4 lg:grid-cols-3">
          <UCard class="lg:col-span-2" :ui="{ body: 'p-4 sm:p-4' }">
            <p class="section-label mb-2">Settings</p>
            <form class="space-y-3" @submit.prevent="saveSettings">
              <UFormField label="Description" :hint="`optional, ≤ ${GROUP_DESCRIPTION_MAX_LENGTH} characters`">
                <UTextarea
                  v-model="settings.description"
                  :maxlength="GROUP_DESCRIPTION_MAX_LENGTH"
                  :rows="2"
                  autoresize
                  :disabled="marked"
                  class="w-full"
                  aria-label="Description"
                />
              </UFormField>
              <UFormField help="Scans and revisions of the group space may run Docker-in-Docker on nodes with DinD enabled.">
                <USwitch v-model="settings.canRunPrivileged" label="Can run privileged tasks" :disabled="marked" />
              </UFormField>
              <UFormField label="Worker limit" help="Active workers across the scans of the group space; 0 = unlimited.">
                <NumberInput
                  :model-value="settings.maxWorkers"
                  :min="0"
                  :max="100000"
                  :disabled="marked"
                  class="w-40"
                  aria-label="Worker limit"
                  @update:model-value="settings.maxWorkers = $event ?? 0"
                />
              </UFormField>
              <UAlert
                v-if="settingsError"
                color="error"
                variant="subtle"
                icon="i-lucide-circle-alert"
                title="The group could not be saved"
                :description="settingsError"
              />
              <UButton type="submit" label="Save group" size="sm" :loading="saving" :disabled="!dirty || marked" />
            </form>
          </UCard>
          <UCard :ui="{ body: 'p-4 sm:p-4' }">
            <p class="section-label mb-2">Resources</p>
            <dl class="grid grid-cols-[1fr_max-content] gap-x-4 gap-y-1 text-sm" aria-label="Resources of the group">
              <template v-for="link in resourceLinks" :key="link.label">
                <dt>
                  <NuxtLink v-if="link.to" :to="link.to" class="hover:underline">{{ link.label }}</NuxtLink>
                  <span v-else>{{ link.label }}</span>
                </dt>
                <dd class="tabular-nums">{{ formatCount(link.count) }}</dd>
              </template>
            </dl>
            <p class="mt-3 text-xs text-muted">
              {{
                inUse
                  ? 'A group can be deleted once it holds nothing: move its resources to another space or delete them.'
                  : 'The group holds no resources and can be deleted.'
              }}
            </p>
          </UCard>
        </div>

        <section class="space-y-2" aria-labelledby="group-members-heading">
          <h2 id="group-members-heading" class="section-label">Members</h2>
          <p class="text-xs text-muted">
            Members get access with their next request. A removed member loses access at once and an editor that mounts the group workspace stops; resources the
            member created stay with the group. New members see the group in their editor after a restart.
          </p>
          <form class="flex flex-wrap items-center gap-2" @submit.prevent="addMember">
            <UserPicker v-model="newMember" :exclude="memberIds" :disabled="adding || marked" label="User to add" />
            <UButton type="submit" label="Add member" icon="i-lucide-user-plus" size="sm" :loading="adding" :disabled="!newMember || marked" />
          </form>
          <p v-if="memberError" class="text-xs text-error" role="alert">{{ memberError }}</p>
          <GroupMembersTable :members="group.members" :group-name="group.name" :removing="removing" :disabled="marked" @remove="removeMember" />
        </section>
      </div>
    </template>
  </UDashboardPanel>
</template>
