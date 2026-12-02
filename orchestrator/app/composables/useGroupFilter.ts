import { computed, ref, watch } from 'vue'
import { isValidGroupName } from '#shared/utils/slug'
import {
  GROUP_FILTER_ALL,
  GROUP_FILTER_MINE,
  GROUP_FILTER_PERSONAL,
  groupFilterQuery,
  parseGroupFilter,
  sanitizeGroupFilter,
  type SpaceListQuery,
} from '../utils/groups'

// The group filter of a list page (docs/ui.md §5.5, §5.11, §5.19, §5.21): `?group=<id|name|personal|mine|all>` (the
// links of group badges and the admin group page) wins over `initial` (a remembered value); once the caller's groups
// are loaded, a group the caller no longer belongs to (or `mine` for a non-admin) falls back to "All spaces", so a
// stale link or preference never lists nothing forever. `spacesOnly` lists exactly one space (the credentials page):
// "All spaces" and "Only mine" become "Personal". With `syncQuery`, the address bar follows the filter. Until the groups
// are loaded, a remembered group lists like the default, so a group the caller left never answers 404.

function firstString(value: unknown): string | null {
  const first = Array.isArray(value) ? value[0] : value
  return typeof first === 'string' && first !== '' ? first : null
}

export function useGroupFilter(options: { initial?: string | null; spacesOnly?: boolean; syncQuery?: boolean } = {}) {
  const route = useRoute()
  const router = useRouter()
  const { isAdmin, user } = useAuth()
  const { groups, loaded } = useGroups()
  const fallback = options.spacesOnly ? GROUP_FILTER_PERSONAL : GROUP_FILTER_ALL

  function normalise(value: string): string {
    if (!options.spacesOnly) return value
    return value === GROUP_FILTER_ALL || value === GROUP_FILTER_MINE ? GROUP_FILTER_PERSONAL : value
  }

  // The link's value: a keyword, a group id or a group name (resolved to its id once the groups are known; listing by
  // name works meanwhile). Anything else is ignored.
  const raw = firstString(route.query.group)
  const linked = raw === null ? null : (parseGroupFilter(raw, groups.value) ?? (isValidGroupName(raw) ? raw : null))
  const filter = ref<string>(normalise(linked ?? options.initial ?? fallback))
  const fromLink = linked !== null

  function sanitize(): void {
    const resolved = parseGroupFilter(filter.value, groups.value) ?? filter.value
    const next = normalise(sanitizeGroupFilter(resolved, { groups: groups.value, isAdmin: isAdmin.value }))
    if (next !== filter.value) filter.value = next
  }

  watch(
    loaded,
    (isLoaded) => {
      if (isLoaded) sanitize()
    },
    { immediate: true },
  )

  if (options.syncQuery) {
    watch(filter, (value) => {
      const group = value === fallback ? undefined : value
      if (route.query.group !== group) void router.replace({ query: { ...route.query, group } })
    })
  }

  const keyword = (value: string) => [GROUP_FILTER_ALL, GROUP_FILTER_PERSONAL, GROUP_FILTER_MINE].includes(value)
  /** The list query of the filter (one of group, userId, mine, or nothing). */
  const query = computed<SpaceListQuery>(() => {
    const usable = loaded.value || fromLink || keyword(filter.value)
    return groupFilterQuery(usable ? filter.value : fallback, user.value?.id)
  })
  /** The filter is narrower than the default (an empty list is then "nothing matches", not "nothing yet"). */
  const active = computed(() => filter.value !== fallback)

  return { filter, query, active }
}
