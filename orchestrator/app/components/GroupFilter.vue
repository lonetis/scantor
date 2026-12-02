<script setup lang="ts">
// The group filter of a list toolbar (docs/ui.md §5.5, §5.11, §5.19, §5.21): "All spaces", "Personal", one entry per
// group and, for admins, "Only mine" (the admin's personal space and groups; "All spaces" is everyone's resources for
// an admin). The value is GROUP_FILTER_ALL, _PERSONAL, _MINE or a group id; groupFilterQuery() maps it to the list
// query. `spaces-only` offers exactly one space at a time (the credentials list, which lists one space). Hidden while
// there is nothing to choose.
const props = withDefaults(defineProps<{ spacesOnly?: boolean }>(), { spacesOnly: false })
const model = defineModel<string>({ required: true })

const SEARCH_FROM = 8

const { isAdmin } = useAuth()
const { groups } = useGroups()

const items = computed(() => [
  ...(props.spacesOnly ? [] : [{ label: 'All spaces', value: GROUP_FILTER_ALL, icon: 'i-lucide-layers' }]),
  ...(!props.spacesOnly && isAdmin.value ? [{ label: 'Only mine', value: GROUP_FILTER_MINE, icon: 'i-lucide-user-check' }] : []),
  { label: 'Personal', value: GROUP_FILTER_PERSONAL, icon: 'i-lucide-user-round' },
  ...groups.value.map((group) => ({ label: group.name, value: group.id, icon: 'i-lucide-group' })),
])

const visible = computed(
  () => groups.value.length > 0 || (isAdmin.value && !props.spacesOnly) || model.value !== (props.spacesOnly ? GROUP_FILTER_PERSONAL : GROUP_FILTER_ALL),
)
</script>

<template>
  <USelectMenu
    v-if="visible"
    v-model="model"
    :items="items"
    value-key="value"
    :search-input="groups.length >= SEARCH_FROM ? { placeholder: 'Search groups…' } : false"
    size="sm"
    class="w-48"
    aria-label="Filter by group"
  />
</template>
