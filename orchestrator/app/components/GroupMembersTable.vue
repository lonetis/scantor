<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { GroupMember } from '#shared/types/groups'

// Members of a group on /admin/groups/:groupId (docs/ui.md §5.25): name and email, and a two-step "Remove <email>
// from <group>" per row. Removing a member revokes access with the next request and stops an editor of the member
// that mounts the group workspace.
const props = withDefaults(
  defineProps<{
    members: GroupMember[]
    groupName: string
    loading?: boolean
    /** the member whose removal runs */
    removing?: string | null
    /** no removals (a group marked for deletion) */
    disabled?: boolean
  }>(),
  { loading: false, removing: null, disabled: false },
)
const emit = defineEmits<{ remove: [member: GroupMember] }>()

const table = useTemplateRef('table')
const getRowId = tableRowId((member: GroupMember) => member.id)
useTableRowIds(table, getRowId)
const armed = ref<string | null>(null)

function nameOf(member: GroupMember): string {
  return member.email ?? member.name
}

function removeLabel(member: GroupMember): string {
  return armed.value === member.id ? `Confirm removing ${nameOf(member)} from ${props.groupName}` : `Remove ${nameOf(member)} from ${props.groupName}`
}

function remove(member: GroupMember): void {
  if (armed.value !== member.id) {
    armed.value = member.id
    return
  }
  armed.value = null
  emit('remove', member)
}

const columns: TableColumn<GroupMember>[] = [
  { accessorKey: 'name', header: 'Name' },
  { accessorKey: 'email', header: 'Email' },
  { id: 'actions', header: '', meta: { class: { td: 'text-end w-px' } } },
]
</script>

<template>
  <UTable
    ref="table"
    :get-row-id="getRowId"
    :data="members"
    :columns="columns"
    :loading="loading"
    :aria-label="`Members of ${groupName}`"
    empty="No members yet."
    :ui="{ td: 'py-2 text-sm', th: 'py-2 text-xs' }"
  >
    <template #name-cell="{ row }">
      <span class="font-medium">{{ row.original.name }}</span>
    </template>
    <template #email-cell="{ row }">
      <span class="font-mono text-xs">{{ row.original.email ?? '–' }}</span>
    </template>
    <template #actions-cell="{ row }">
      <UTooltip :text="removeLabel(row.original)">
        <UButton
          :icon="armed === row.original.id ? 'i-lucide-check' : 'i-lucide-user-minus'"
          :label="armed === row.original.id ? 'Confirm' : undefined"
          size="xs"
          color="error"
          :variant="armed === row.original.id ? 'soft' : 'ghost'"
          :loading="removing === row.original.id"
          :disabled="disabled"
          :aria-label="removeLabel(row.original)"
          @click="remove(row.original)"
          @blur="armed = null"
        />
      </UTooltip>
    </template>
  </UTable>
</template>
