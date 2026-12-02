import { shallowRef } from 'vue'
import type { Group } from '#shared/types/groups'
import { toApiError } from '../utils/errors'
import { shortId } from '../utils/format'

// Who created a resource (docs/ui.md §5.5, §5.11): `userId` on a representation is its creator. Admins resolve any user
// (getUser, the email); members resolve the creators of group resources through the group's member list (getGroup,
// names only), because getUser is admin-only. The caller is "you"; a user not resolved (yet) keeps the short id.
// Lookups are shared by every component of the tab, one in flight per user or group. A failed lookup is retried after
// USER_LABEL_RETRY_MS; an answered lookup that left the user unknown (a member who joined after it, a former member, a
// deleted user) is repeated after USER_LABEL_STALE_MS; refresh() (the pages' refresh buttons) repeats them on the next
// render.

/** A failed lookup (network, 5xx) may run again after this. */
export const USER_LABEL_RETRY_MS = 5_000
/** An answered lookup that left a user unknown may run again after this. */
export const USER_LABEL_STALE_MS = 60_000

const labels = shallowRef<Record<string, string>>({})
/** Lookups by key (`user:<id>`, `group:<id>`): the time from which the lookup may run again (Infinity while in flight). */
const lookups = new Map<string, number>()

/** Runs one lookup unless it is in flight or ran recently; a failure frees the key for a retry after a short delay. */
async function lookup(key: string, read: () => Promise<Record<string, string>>): Promise<void> {
  if ((lookups.get(key) ?? 0) > Date.now()) return
  lookups.set(key, Number.POSITIVE_INFINITY)
  try {
    const entries = await read()
    if (Object.keys(entries).length > 0) labels.value = { ...labels.value, ...entries }
    lookups.set(key, Date.now() + USER_LABEL_STALE_MS)
  } catch (cause) {
    lookups.set(key, Date.now() + USER_LABEL_RETRY_MS)
    throw cause
  }
}

export function useUserLabels() {
  const api = useApi()
  const { user, isAdmin } = useAuth()

  async function resolve(userId: string, groupId: string | null | undefined): Promise<void> {
    if (isAdmin.value) {
      await lookup(`user:${userId}`, async () => {
        try {
          const found = await api<User>(`/api/users/${encodeURIComponent(userId)}`, { background: true })
          return { [userId]: found.email }
        } catch (cause) {
          // A deleted user is an answer (repeated only after USER_LABEL_STALE_MS), not a failure to retry soon.
          if (toApiError(cause).code === 'notFound') return {}
          throw cause
        }
      })
      return
    }
    if (!groupId) return
    await lookup(`group:${groupId}`, async () => {
      const group = await api<Group>(`/api/groups/${encodeURIComponent(groupId)}`, { background: true })
      return Object.fromEntries(group.members.map((member) => [member.id, member.name]))
    })
  }

  /** The creator's label: "you", a name or email once loaded, else the short id (loading starts on first use). */
  function label(userId: string | null | undefined, groupId?: string | null): string {
    if (!userId) return '–'
    if (userId === user.value?.id) return 'you'
    const known = labels.value[userId]
    if (known) return known
    queueMicrotask(() => {
      resolve(userId, groupId).catch((cause: unknown) => console.warn('[users] resolving a creator failed', cause))
    })
    return shortId(userId)
  }

  /** Lets every finished lookup run again on the next render (lookups in flight keep running). */
  function refresh(): void {
    for (const [key, until] of lookups) {
      if (until !== Number.POSITIVE_INFINITY) lookups.delete(key)
    }
  }

  return { label, refresh }
}
