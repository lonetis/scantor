<script setup lang="ts">
import { refDebounced } from '@vueuse/core'

// Pick a user by name or email (docs/ui.md §5.25, admins): a server search over listUsers?q= (debounced 300 ms), the
// users in `exclude` (the current members) left out. The model is the chosen user id.
const props = withDefaults(defineProps<{ exclude?: readonly string[]; disabled?: boolean; label?: string }>(), {
  exclude: () => [],
  disabled: false,
  label: 'User',
})
const model = defineModel<string | undefined>({ default: undefined })

const SEARCH_DEBOUNCE_MS = 300
const LIMIT = 20

const api = useApi()
const search = ref('')
const query = refDebounced(
  computed(() => search.value.trim().slice(0, 100)),
  SEARCH_DEBOUNCE_MS,
)
const found = shallowRef<User[]>([])
const loading = ref(false)
let generation = 0

async function load(): Promise<void> {
  const current = ++generation
  loading.value = true
  try {
    const page = await api<Page<User>>('/api/users', { query: apiQuery({ q: query.value || null, limit: LIMIT }), toast: false })
    if (current === generation) found.value = page.items
  } catch (cause) {
    console.error('[users] searching users failed', cause)
  } finally {
    if (current === generation) loading.value = false
  }
}

watch(query, () => void load(), { immediate: true })

const items = computed(() =>
  found.value.filter((user) => !props.exclude.includes(user.id)).map((user) => ({ label: user.name, value: user.id, description: user.email })),
)
</script>

<template>
  <USelectMenu
    v-model="model"
    v-model:search-term="search"
    :items="items"
    value-key="value"
    ignore-filter
    :loading="loading"
    :disabled="disabled"
    placeholder="Search users by name or email"
    :search-input="{ placeholder: 'Name or email…' }"
    :aria-label="label"
    class="w-full sm:w-80"
  />
</template>
