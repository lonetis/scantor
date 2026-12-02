<script setup lang="ts">
// The space a new or moved resource lands in (docs/ui.md §2.1, §5.6, §5.12, §5.19, §5.22): "Personal" (the caller's
// personal space, model null) or one of the caller's groups (admins: every group), model = the group id. Hidden while
// there is nothing to choose, unless `alwaysShow`; `current` marks the resource's own space as unavailable (move).
const props = withDefaults(
  defineProps<{
    label?: string
    hint?: string
    help?: string
    /** the space the resource is in now (group id, or null for the caller's personal space); not selectable */
    current?: { groupId: string | null } | null
    alwaysShow?: boolean
    disabled?: boolean
  }>(),
  { label: 'Group', hint: undefined, help: undefined, current: null, alwaysShow: false, disabled: false },
)
const model = defineModel<string | null>({ default: null })

const PERSONAL = 'personal'
const SEARCH_FROM = 8

const { groups } = useGroups()

const items = computed(() => [
  {
    label: props.current?.groupId === null ? 'Personal (current)' : 'Personal',
    value: PERSONAL,
    icon: 'i-lucide-user-round',
    disabled: props.current?.groupId === null,
  },
  ...groups.value.map((group) => ({
    label: props.current?.groupId === group.id ? `${group.name} (current)` : group.name,
    value: group.id,
    icon: 'i-lucide-group',
    description: plural(group.memberCount, 'member'),
    disabled: props.current?.groupId === group.id,
  })),
])

const selected = computed({
  get: () => model.value ?? PERSONAL,
  set: (value: string) => (model.value = value === PERSONAL ? null : value),
})

const visible = computed(() => props.alwaysShow || groups.value.length > 0 || model.value !== null)
</script>

<template>
  <UFormField v-if="visible" :label="label" :hint="hint" :help="help">
    <USelectMenu
      v-model="selected"
      :items="items"
      value-key="value"
      :search-input="groups.length >= SEARCH_FROM ? { placeholder: 'Search groups…' } : false"
      :disabled="disabled"
      :aria-label="label"
      class="w-full sm:max-w-xs"
    />
  </UFormField>
</template>
