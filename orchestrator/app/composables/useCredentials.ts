import type { MaybeRefOrGetter } from 'vue'
import { ref, shallowRef, toValue } from 'vue'
import type { CreateCredentialBody, UpdateCredentialBody } from '#shared/schemas/tasks'
import type { GitCredential } from '#shared/types/credentials'

// Git credentials (docs/api.md §4.5, docs/ui.md §5.19) of one space: `group` (a group id) lists that group's credentials,
// `owner` another user's personal ones (admins picking the credential of that user's git task), both null the caller's
// personal ones (listCredentials lists exactly one space, the one a git task of that space may reference). Mutations
// throw ApiError so the form modal shows errors inline; tokens never come back from the API.

export function useCredentials(group: MaybeRefOrGetter<string | null> = null, owner: MaybeRefOrGetter<string | null> = null) {
  const api = useApi()
  const credentials = shallowRef<GitCredential[]>([])
  const loading = ref(false)
  const loaded = ref(false)
  const error = shallowRef<ApiError | null>(null)
  let generation = 0

  async function load(): Promise<void> {
    const current = ++generation
    loading.value = true
    try {
      const groupId = toValue(group)
      const query = apiQuery(groupId ? { group: groupId } : { userId: toValue(owner) })
      const result = await api<ItemList<GitCredential>>('/api/credentials', { query, toast: false })
      if (current !== generation) return
      credentials.value = result.items
      error.value = null
      loaded.value = true
    } catch (cause) {
      if (current === generation) error.value = toApiError(cause)
    } finally {
      if (current === generation) loading.value = false
    }
  }

  function replace(credential: GitCredential): void {
    const others = credentials.value.filter((item) => item.id !== credential.id)
    credentials.value = [...others, credential].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Drops a credential that left the listed space (deleted, or moved to another space). */
  function remove(credentialId: string): void {
    credentials.value = credentials.value.filter((item) => item.id !== credentialId)
  }

  async function createCredential(body: CreateCredentialBody): Promise<GitCredential> {
    const created = await api<GitCredential>('/api/credentials', { method: 'POST', body, toast: false })
    // A create lands in the caller's own space, never in another user's listed one.
    if ((created.groupId ?? null) === (toValue(group) ?? null) && !toValue(owner)) replace(created)
    return created
  }

  async function updateCredential(credentialId: string, body: UpdateCredentialBody): Promise<GitCredential> {
    const updated = await api<GitCredential>(`/api/credentials/${credentialId}`, { method: 'PATCH', body, toast: false })
    replace(updated)
    return updated
  }

  async function deleteCredential(credentialId: string): Promise<void> {
    await api(`/api/credentials/${credentialId}`, { method: 'DELETE' })
    remove(credentialId)
  }

  void load()

  return { credentials, loading, loaded, error, load, remove, createCredential, updateCredential, deleteCredential }
}
