<script setup lang="ts">
import type { DropdownMenuItem, TableColumn, TableRow } from '@nuxt/ui'
import type { GroupSummary } from '#shared/types/groups'

// Groups of /admin/groups (docs/ui.md §5.25): name (link), description, members, state ("deleting" while the group is
// marked for deletion) and creation; row actions Open and Delete, which is "Resume deletion" for a marked group (a
// deletion whose request stopped before its job started resumes, or the mark clears). A row opens the group page.
withDefaults(defineProps<{ groups: GroupSummary[]; loading?: boolean }>(), { loading: false })
const emit = defineEmits<{ delete: [group: GroupSummary] }>()

const table = useTemplateRef('table')
const getRowId = tableRowId((group: GroupSummary) => group.id)
useTableRowIds(table, getRowId)

function actionsFor(group: GroupSummary): DropdownMenuItem[][] {
  const deletion = groupDeleteAction(group)
  return [
    [{ label: 'Open', icon: 'i-lucide-arrow-up-right', to: `/admin/groups/${group.id}` }],
    [
      {
        label: deletion.resume ? deletion.label : 'Delete',
        icon: 'i-lucide-trash-2',
        color: 'error',
        disabled: deletion.disabled,
        onSelect: () => emit('delete', group),
      },
    ],
  ]
}

const columns: TableColumn<GroupSummary>[] = [
  { accessorKey: 'name', header: 'Name' },
  { accessorKey: 'memberCount', header: 'Members' },
  { id: 'state', header: 'State' },
  { accessorKey: 'createdAt', header: 'Created' },
  { id: 'actions', header: '', meta: { class: { td: 'text-end w-px' } } },
]

function open(_event: Event, row: TableRow<GroupSummary>): void {
  void navigateTo(`/admin/groups/${row.original.id}`)
}
</script>

<template>
  <UTable
    ref="table"
    :get-row-id="getRowId"
    :data="groups"
    :columns="columns"
    :loading="loading"
    aria-label="Groups"
    empty="No groups."
    sticky
    class="cursor-pointer"
    :ui="{ td: 'py-2 text-sm', th: 'py-2 text-xs' }"
    @select="open"
  >
    <template #name-cell="{ row }">
      <NuxtLink
        :to="`/admin/groups/${row.original.id}`"
        class="font-mono font-medium hover:underline"
        :class="{ 'text-muted': row.original.deleting }"
        @click.stop
        >{{ row.original.name }}</NuxtLink
      >
      <p v-if="row.original.description" class="max-w-md truncate text-xs text-muted">{{ row.original.description }}</p>
    </template>
    <template #memberCount-cell="{ row }">
      <span class="tabular-nums">{{ row.original.memberCount }}</span>
    </template>
    <template #state-cell="{ row }">
      <UBadge v-if="row.original.deleting" label="deleting" color="warning" variant="subtle" size="xs" icon="i-lucide-loader-circle" />
      <span v-else class="text-xs text-dimmed">active</span>
    </template>
    <template #createdAt-cell="{ row }">
      <RelativeTime :value="row.original.createdAt" />
    </template>
    <template #actions-cell="{ row }">
      <UDropdownMenu :items="actionsFor(row.original)" :content="{ align: 'end' }">
        <UTooltip :text="`Group actions for ${row.original.name}`">
          <UButton
            icon="i-lucide-ellipsis-vertical"
            color="neutral"
            variant="ghost"
            size="xs"
            :aria-label="`Group actions for ${row.original.name}`"
            @click.stop
          />
        </UTooltip>
      </UDropdownMenu>
    </template>
  </UTable>
</template>
