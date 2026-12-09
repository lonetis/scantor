<script setup lang="ts">
import type { DropdownMenuItem, TableColumn } from '@nuxt/ui'
import { useNow } from '@vueuse/core'
import type { OptOut } from '#shared/types/opt-outs'

// The opt-out list of /admin/opt-outs (docs/ui.md §5.27): kind, value (and the admin's note), what it covers (the
// CLI's COVERS column; "addresses changed <time>" as tooltip once a refresh changed a domain's addresses or an AS
// number's prefixes), the resolution of domains and AS numbers (why its last lookup failed and why the compile left it
// out), where it came from (the opt-out request, "request deleted" when its `optOutRequestState` is null, or the admin
// who added it) and when. The value may be a visitor's text: text only. The row menu edits an opt-out;
// "Remove opt-out <value>" takes two clicks (the GroupMembersTable pattern).
withDefaults(
  defineProps<{
    optOuts: OptOut[]
    loading?: boolean
    /** the opt-out whose removal runs */
    removing?: string | null
    empty?: string
  }>(),
  { loading: false, removing: null, empty: 'No opt-outs match.' },
)

const emit = defineEmits<{
  edit: [optOut: OptOut]
  remove: [optOut: OptOut]
}>()

const table = useTemplateRef('table')
const getRowId = tableRowId((optOut: OptOut) => optOut.id)
useTableRowIds(table, getRowId)
const armed = ref<string | null>(null)
const now = useNow({ interval: 30_000 })

function valueOf(optOut: OptOut): string {
  return stripEscapes(optOut.value)
}

function removeLabel(optOut: OptOut): string {
  return armed.value === optOut.id ? `Confirm removing opt-out ${valueOf(optOut)}` : `Remove opt-out ${valueOf(optOut)}`
}

function remove(optOut: OptOut): void {
  if (armed.value !== optOut.id) {
    armed.value = optOut.id
    return
  }
  armed.value = null
  emit('remove', optOut)
}

/** "addresses changed <relative time>" once a refresh changed what a domain or AS number covers. */
function changedText(optOut: OptOut): string | null {
  const changedAt = optOut.kind === 'domain' || optOut.kind === 'asn' ? optOut.resolution?.changedAt : null
  return changedAt ? `addresses changed ${formatRelativeTime(changedAt, now.value.getTime())}` : null
}

function actionsFor(optOut: OptOut): DropdownMenuItem[][] {
  const request = optOutRequestLink(optOut)
  return [
    [
      { label: 'Edit opt-out', icon: 'i-lucide-pencil', onSelect: () => emit('edit', optOut) },
      ...(request ? [{ label: 'View opt-out request', icon: 'i-lucide-eye', to: request }] : []),
    ],
  ]
}

const columns: TableColumn<OptOut>[] = [
  { accessorKey: 'kind', header: 'Kind' },
  { accessorKey: 'value', header: 'Value' },
  { id: 'covers', header: 'Covers' },
  { id: 'resolution', header: 'Resolution' },
  { id: 'source', header: 'Source' },
  { accessorKey: 'createdAt', header: 'Created' },
  { id: 'actions', header: '', meta: { class: { td: 'text-end w-px whitespace-nowrap' } } },
]
</script>

<template>
  <UTable
    ref="table"
    :get-row-id="getRowId"
    :data="optOuts"
    :columns="columns"
    :loading="loading"
    aria-label="Opt-out list"
    :empty="empty"
    sticky
    :ui="{ td: 'py-2 text-sm', th: 'py-2 text-xs' }"
  >
    <template #kind-cell="{ row }">
      <UBadge :label="optOutKindLabel(row.original.kind)" color="neutral" variant="soft" size="xs" class="whitespace-nowrap" />
    </template>
    <template #value-cell="{ row }">
      <span class="font-mono text-xs break-all">{{ valueOf(row.original) }}</span>
      <p v-if="row.original.note" class="max-w-md truncate text-xs text-muted">{{ stripEscapes(row.original.note) }}</p>
    </template>
    <template #covers-cell="{ row }">
      <UTooltip v-if="changedText(row.original)" :text="changedText(row.original)!">
        <span class="whitespace-nowrap text-xs underline decoration-dotted underline-offset-2">{{ coversText(row.original) }}</span>
      </UTooltip>
      <span v-else class="whitespace-nowrap text-xs" :class="row.original.kind === 'domain' && !row.original.blockAddresses ? 'text-muted' : ''">{{
        coversText(row.original)
      }}</span>
    </template>
    <template #resolution-cell="{ row }">
      <div v-if="row.original.resolution" class="flex flex-wrap items-center gap-1.5 text-xs">
        <StatusBadge kind="optOutResolution" :state="row.original.resolution.state" />
        <RelativeTime v-if="row.original.resolution.at" :value="row.original.resolution.at" />
        <span v-if="row.original.resolution.error" class="text-error">{{ resolutionErrorText(row.original.resolution.error) }}</span>
        <span v-if="row.original.resolution.excluded" class="text-warning">{{ exclusionText(row.original.resolution.excluded) }}</span>
      </div>
      <span v-else class="text-xs text-dimmed">–</span>
    </template>
    <template #source-cell="{ row }">
      <template v-if="row.original.optOutRequestId">
        <NuxtLink
          v-if="optOutRequestLink(row.original)"
          :to="optOutRequestLink(row.original)!"
          class="text-xs text-primary hover:underline"
          :aria-label="`Opt-out request of ${valueOf(row.original)}`"
          >request</NuxtLink
        >
        <span v-else class="text-xs text-dimmed">request deleted</span>
      </template>
      <span v-else-if="row.original.createdBy" class="inline-flex items-center gap-1 text-xs text-muted">
        added by <IdChip :id="row.original.createdBy" :copyable="false" />
      </span>
      <span v-else class="text-xs text-dimmed">–</span>
    </template>
    <template #createdAt-cell="{ row }">
      <RelativeTime :value="row.original.createdAt" />
    </template>
    <template #actions-cell="{ row }">
      <div class="flex items-center justify-end gap-1">
        <UDropdownMenu :items="actionsFor(row.original)" :content="{ align: 'end' }">
          <UTooltip :text="`Opt-out actions for ${valueOf(row.original)}`" :content="{ side: 'left' }">
            <UButton icon="i-lucide-ellipsis-vertical" color="neutral" variant="ghost" size="xs" :aria-label="`Opt-out actions for ${valueOf(row.original)}`" />
          </UTooltip>
        </UDropdownMenu>
        <UTooltip :text="removeLabel(row.original)">
          <UButton
            :icon="armed === row.original.id ? 'i-lucide-check' : 'i-lucide-trash-2'"
            :label="armed === row.original.id ? 'Confirm' : undefined"
            size="xs"
            color="error"
            :variant="armed === row.original.id ? 'soft' : 'ghost'"
            :loading="removing === row.original.id"
            :aria-label="removeLabel(row.original)"
            @click="remove(row.original)"
            @blur="armed = null"
          />
        </UTooltip>
      </div>
    </template>
  </UTable>
</template>
