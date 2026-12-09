<script setup lang="ts">
import type { DropdownMenuItem, TableColumn, TableRow } from '@nuxt/ui'
import type { OptOutRequest } from '#shared/types/opt-outs'

// The opt-out requests of /admin/opt-outs (docs/ui.md §5.27): the first three targets (kind and value), the contact,
// the message, the client block, when it was submitted and decided, and its state. Everything but the state and the
// times is what an anonymous visitor wrote: text only (stripEscapes), never a link. A row opens the request; its menu
// approves, rejects or deletes it, or deletes every pending request of its client block.
withDefaults(defineProps<{ requests: OptOutRequest[]; loading?: boolean; empty?: string }>(), { loading: false, empty: 'No opt-out requests match.' })

const emit = defineEmits<{
  view: [request: OptOutRequest]
  approve: [request: OptOutRequest]
  reject: [request: OptOutRequest]
  delete: [request: OptOutRequest]
  deleteBlock: [request: OptOutRequest]
}>()

const MESSAGE_PREVIEW_LENGTH = 120

const table = useTemplateRef('table')
const getRowId = tableRowId((request: OptOutRequest) => request.id)
useTableRowIds(table, getRowId)

/** The first target names the row (its menu button and the accessible names of its actions). */
function firstTarget(request: OptOutRequest): string {
  return stripEscapes(request.targets[0]?.value ?? request.id)
}

function messagePreview(message: string | null): string {
  if (!message) return ''
  const text = stripEscapes(message).replace(/\s+/g, ' ').trim()
  return text.length > MESSAGE_PREVIEW_LENGTH ? `${text.slice(0, MESSAGE_PREVIEW_LENGTH)}…` : text
}

function actionsFor(request: OptOutRequest): DropdownMenuItem[][] {
  const pending = request.state === 'pending'
  return [
    [
      { label: 'View opt-out request', icon: 'i-lucide-eye', onSelect: () => emit('view', request) },
      ...(pending
        ? [
            { label: 'Approve opt-out request', icon: 'i-lucide-check', onSelect: () => emit('approve', request) },
            { label: 'Reject opt-out request', icon: 'i-lucide-x', onSelect: () => emit('reject', request) },
          ]
        : []),
    ],
    [
      { label: 'Delete opt-out request', icon: 'i-lucide-trash-2', color: 'error', onSelect: () => emit('delete', request) },
      ...(pending
        ? [
            {
              label: `Delete pending requests from ${request.clientBlock}`,
              icon: 'i-lucide-trash',
              color: 'error' as const,
              onSelect: () => emit('deleteBlock', request),
            },
          ]
        : []),
    ],
  ]
}

const columns: TableColumn<OptOutRequest>[] = [
  { id: 'targets', header: 'Targets' },
  { id: 'contact', header: 'Contact' },
  { id: 'message', header: 'Message' },
  { accessorKey: 'clientBlock', header: 'Client block' },
  { accessorKey: 'createdAt', header: 'Submitted' },
  { accessorKey: 'state', header: 'State' },
  { accessorKey: 'decidedAt', header: 'Decided' },
  { id: 'actions', header: '', meta: { class: { td: 'text-end w-px' } } },
]

function open(_event: Event, row: TableRow<OptOutRequest>): void {
  emit('view', row.original)
}
</script>

<template>
  <UTable
    ref="table"
    :get-row-id="getRowId"
    :data="requests"
    :columns="columns"
    :loading="loading"
    aria-label="Opt-out requests"
    :empty="empty"
    sticky
    class="cursor-pointer"
    :ui="{ td: 'py-2 text-sm', th: 'py-2 text-xs' }"
    @select="open"
  >
    <template #targets-cell="{ row }">
      <ul class="flex max-w-md flex-col gap-0.5">
        <li v-for="target in visibleTargets(row.original.targets).shown" :key="`${target.kind} ${target.value}`" class="flex min-w-0 items-center gap-1.5">
          <UBadge :label="target.kind" color="neutral" variant="soft" size="xs" class="shrink-0 font-mono" />
          <span class="truncate font-mono text-xs">{{ stripEscapes(target.value) }}</span>
        </li>
        <li v-if="visibleTargets(row.original.targets).more > 0" class="text-xs text-muted">+{{ visibleTargets(row.original.targets).more }} more</li>
      </ul>
    </template>
    <template #contact-cell="{ row }">
      <span v-if="requestContact(row.original)" class="block max-w-48 truncate text-xs">{{ requestContact(row.original) }}</span>
      <span v-else class="text-xs text-dimmed">–</span>
    </template>
    <template #message-cell="{ row }">
      <span v-if="row.original.message" class="block max-w-xs truncate text-xs text-muted">{{ messagePreview(row.original.message) }}</span>
      <span v-else class="text-xs text-dimmed">–</span>
    </template>
    <template #clientBlock-cell="{ row }">
      <span class="font-mono text-xs">{{ row.original.clientBlock }}</span>
    </template>
    <template #createdAt-cell="{ row }">
      <RelativeTime :value="row.original.createdAt" />
    </template>
    <template #state-cell="{ row }">
      <StatusBadge kind="optOutRequest" :state="row.original.state" />
    </template>
    <template #decidedAt-cell="{ row }">
      <span v-if="row.original.decidedAt" class="flex flex-wrap items-center gap-1 text-xs">
        <RelativeTime :value="row.original.decidedAt" />
        <span v-if="row.original.decidedBy" class="inline-flex items-center gap-1 text-muted"
          >by <IdChip :id="row.original.decidedBy" :copyable="false"
        /></span>
      </span>
      <span v-else class="text-xs text-dimmed">–</span>
    </template>
    <template #actions-cell="{ row }">
      <UDropdownMenu :items="actionsFor(row.original)" :content="{ align: 'end' }">
        <UTooltip :text="`Opt-out request actions for ${firstTarget(row.original)}`" :content="{ side: 'left' }">
          <UButton
            icon="i-lucide-ellipsis-vertical"
            color="neutral"
            variant="ghost"
            size="xs"
            :aria-label="`Opt-out request actions for ${firstTarget(row.original)}`"
            @click.stop
          />
        </UTooltip>
      </UDropdownMenu>
    </template>
  </UTable>
</template>
