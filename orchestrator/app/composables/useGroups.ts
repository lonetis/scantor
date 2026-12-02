import type { EffectScope, MaybeRefOrGetter } from 'vue'
import { computed, effectScope, ref, shallowRef, toValue, watch } from 'vue'
import type { CreateGroupBody, UpdateGroupBody } from '#shared/schemas/groups'
import type { Group, GroupSummary } from '#shared/types/groups'
import { groupSearchQuery } from '../utils/groups'

// Groups (docs/api.md tag `groups`, docs/ui.md §5.25, §7, §9). `useGroups()` is the singleton list of the groups the
// caller can bind resources to (listGroups: the caller's groups; admins: every group), polled every 60 s and re-read
// when a page that uses it mounts after 15 s, so membership changes reach the selectors and filters. Membership is
// never cached with the account (useCurrentUser). `useAdminGroups()` and `useGroup()` serve the admin pages; their
// mutations throw ApiError for inline errors and never toast on their own.

export const GROUPS_POLL_MS = 60_000
/** A page that mounts re-reads the groups when the last read is older than this. */
export const GROUPS_STALE_MS = 15_000
export const GROUP_POLL_MS = 10_000
const GROUPS_PAGE_LIMIT = 200
/** Admins list every group; selectors stop after this many pages. */
const GROUPS_MAX_PAGES = 5

const all = shallowRef<GroupSummary[]>([])
const loaded = ref(false)
const error = shallowRef<ApiError | null>(null)
let inFlight: Promise<void> | null = null
let loadedAt = 0
let scope: EffectScope | null = null
let readAll: ((background: boolean) => Promise<GroupSummary[]>) | null = null

function refreshGroups(background: boolean): Promise<void> {
  if (!readAll) return Promise.resolve()
  const read = readAll
  inFlight ??= read(background)
    .then(
      (items) => {
        all.value = items
        error.value = null
        loaded.value = true
        loadedAt = Date.now()
      },
      (cause: unknown) => {
        error.value = toApiError(cause)
        throw error.value
      },
    )
    .finally(() => {
      inFlight = null
    })
  return inFlight
}

export function useGroups() {
  if (!scope) {
    const api = useApi()
    readAll = async (background) => {
      const items: GroupSummary[] = []
      let cursor: string | null = null
      for (let page = 0; page < GROUPS_MAX_PAGES; page++) {
        const result: Page<GroupSummary> = await api<Page<GroupSummary>>('/api/groups', {
          query: apiQuery({ cursor, limit: GROUPS_PAGE_LIMIT }),
          background,
          toast: false,
        })
        items.push(...result.items)
        cursor = result.nextCursor ?? null
        if (cursor === null) break
      }
      return items
    }
    scope = effectScope(true)
    scope.run(() => {
      usePoll(() => refreshGroups(true), { intervalMs: GROUPS_POLL_MS, immediate: false })
    })
  }
  if (Date.now() - loadedAt > GROUPS_STALE_MS && !inFlight) {
    refreshGroups(true).catch((cause: unknown) => console.warn('[groups] loading the groups failed', cause))
  }

  /** The groups resources can be bound to (a group being deleted is hidden; admins see it only in the admin list). */
  const groups = computed(() => all.value.filter((group) => !group.deleting))

  function byId(groupId: string | null | undefined): GroupSummary | null {
    return groupId ? (groups.value.find((group) => group.id === groupId) ?? null) : null
  }

  return {
    groups,
    loaded,
    error,
    byId,
    /** The group's name, or null when the caller cannot see the group. */
    nameOf: (groupId: string | null | undefined) => byId(groupId)?.name ?? null,
    /** Re-reads the groups (after a change elsewhere in this tab). */
    refresh: () => refreshGroups(false),
  }
}

/** The groups list of /admin/groups: cursor paging over listGroups with a name-prefix search. */
export function useAdminGroups(search: MaybeRefOrGetter<string>) {
  const api = useApi()
  const list = useCursorList<GroupSummary>(
    (cursor, { background }) =>
      api<Page<GroupSummary>>('/api/groups', {
        query: apiQuery({ q: groupSearchQuery(toValue(search)), cursor, limit: 50 }),
        background,
        toast: !background,
      }),
    { immediate: false },
  )

  watch(
    () => groupSearchQuery(toValue(search)),
    () => {
      list.reset().catch((cause: unknown) => console.error('[groups] loading the groups failed', cause))
    },
    { immediate: true },
  )

  const deleting = computed(() => list.items.value.some((group) => group.deleting))
  const poll = usePoll(() => list.refresh({ background: true }), { intervalMs: () => (deleting.value ? GROUP_POLL_MS : GROUPS_POLL_MS), immediate: false })

  async function createGroup(body: CreateGroupBody): Promise<Group> {
    const group = await api<Group>('/api/groups', { method: 'POST', body, toast: false })
    list.items.value = [group, ...list.items.value.filter((item) => item.id !== group.id)]
    return group
  }

  /** deleteGroup: 202 with the groupDelete job; the row shows "deleting" until the group is gone. */
  async function deleteGroup(groupId: string): Promise<JobRef> {
    const result = await api<JobAccepted>(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE', toast: false })
    list.items.value = list.items.value.map((item) => (item.id === groupId ? { ...item, deleting: true } : item))
    return result.job
  }

  return { ...list, polling: poll.running, refresh: poll.refresh, createGroup, deleteGroup }
}

/** One group (getGroup) with its members, polled every 10 s, and the admin mutations of the detail page. */
export function useGroup(groupId: MaybeRefOrGetter<string>) {
  const api = useApi()
  const group = shallowRef<Group | null>(null)
  const loadError = shallowRef<ApiError | null>(null)
  const path = () => `/api/groups/${encodeURIComponent(toValue(groupId))}`
  /** Counts local changes: a read that started before one is stale and not applied. */
  let generation = 0

  async function load(): Promise<void> {
    const read = generation
    try {
      const current = await api<Group>(path(), { background: true })
      if (read === generation) group.value = current
      loadError.value = null
    } catch (cause) {
      loadError.value = toApiError(cause)
      throw loadError.value
    }
  }

  const poll = usePoll(load, { intervalMs: GROUP_POLL_MS })
  watch(
    () => toValue(groupId),
    () => {
      generation++
      group.value = null
      void poll.refresh()
    },
  )

  function set(next: Group): void {
    generation++
    group.value = next
  }

  async function updateGroup(body: UpdateGroupBody): Promise<Group> {
    const next = await api<Group>(path(), { method: 'PATCH', body, toast: false })
    set(next)
    return next
  }

  async function addMember(userId: string): Promise<Group> {
    const next = await api<Group>(`${path()}/members/${encodeURIComponent(userId)}`, { method: 'PUT', toast: false })
    set(next)
    return next
  }

  async function removeMember(userId: string): Promise<void> {
    await api(`${path()}/members/${encodeURIComponent(userId)}`, { method: 'DELETE', toast: false })
    const current = group.value
    if (current) set({ ...current, members: current.members.filter((member) => member.id !== userId), memberCount: Math.max(0, current.memberCount - 1) })
  }

  async function deleteGroup(): Promise<JobRef> {
    const result = await api<JobAccepted>(path(), { method: 'DELETE', toast: false })
    return result.job
  }

  return { group, error: loadError, refreshing: poll.running, refresh: poll.refresh, updateGroup, addMember, removeMember, deleteGroup }
}
