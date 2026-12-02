import { randomUUID } from 'node:crypto'
import type { CreateCredentialBody, ListCredentialsQuery, UpdateCredentialBody } from '#shared/schemas/tasks'
import type { Credential } from '#shared/types/credentials'
import type { GroupRef } from '#shared/types/groups'
import type { CredentialDoc } from '../../types/documents'
import type { UserPrincipal } from '../../utils/principal'
import { loadOwned, referenceFilter, resolveTargetSpace } from '../../utils/authz'
import { apiError, validationError } from '../../utils/errors'
import { isLiveGroup } from '../../utils/groups'
import { useLogger } from '../../utils/logger'
import { useCollections } from '../../utils/mongo'
import { decryptSecret, encryptSecret, SecretDecryptionError } from '../../utils/secrets'
import { isoDate, isoDateOrNull } from '../../utils/serialize'
import { loadGroupRefs, spaceFieldsOf } from '../groups/refs'
import { writeEvent } from '../scans/events'

// Git credentials (docs/api.md §4.5, docs/data-model.md §4.9, security.md WS-7): the token is stored only as
// `secretEnc` (AES-256-GCM, HKDF label `credentials`, AAD `credentials:<_id>:secretEnc`) and never returned; the API
// shows `last4`. Tokens reach git only through GIT_CONFIG_* variables of a git helper, for the exact host. A token is
// bound to its host: changing the host requires the token again, so the API never redirects a stored token.
// A credential lives in a space (docs/data-model.md §2.2): every member of a group uses the group's credentials, and a
// task uses only credentials of its own space. Names are unique per space. The AAD is bound to the id only, so a move
// to another space needs no re-encryption.

export function credentialAad(id: string): string {
  return `credentials:${id}:secretEnc`
}

export function toApiCredential(doc: CredentialDoc, refs: ReadonlyMap<string, GroupRef>): Credential {
  return {
    id: doc._id,
    userId: doc.userId,
    ...spaceFieldsOf(doc, refs),
    kind: doc.kind,
    name: doc.name,
    host: doc.host,
    username: doc.username,
    last4: doc.last4,
    lastUsedAt: isoDateOrNull(doc.lastUsedAt),
    createdAt: isoDate(doc.createdAt),
    updatedAt: isoDate(doc.updatedAt),
  }
}

async function representation(doc: CredentialDoc): Promise<Credential> {
  return toApiCredential(doc, await loadGroupRefs([doc.groupId]))
}

function last4(token: string): string {
  return token.slice(-4)
}

function isDuplicateKey(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000
}

function nameTaken(name: string | undefined): never {
  throw apiError('alreadyExists', `a credential named ${name ?? 'like this'} already exists in this space`)
}

/**
 * listCredentials: the credentials of ONE space (docs/api.md §1.3), which are exactly what a task there may use: the
 * personal space by default (admins too), a group the caller is a member of (admins: any group), or with `userId`
 * another user's personal space (admins only). Sorted by name.
 */
export async function listCredentials(principal: UserPrincipal, query: ListCredentialsQuery = {}): Promise<{ items: Credential[] }> {
  const docs = await useCollections()
    .credentials.find(await referenceFilter(principal, { group: query.group, userId: query.userId }))
    .sort({ name: 1 })
    .toArray()
  const refs = await loadGroupRefs(docs.map((doc) => doc.groupId))
  return { items: docs.map((doc) => toApiCredential(doc, refs)) }
}

/** createCredential into the target space (`group`; omitted or null: the caller's personal space). */
export async function createCredential(principal: UserPrincipal, body: CreateCredentialBody): Promise<Credential> {
  const target = await resolveTargetSpace(principal, body.group)
  const now = new Date()
  const id = randomUUID()
  const doc: CredentialDoc = {
    _id: id,
    userId: principal.user.id,
    spaceId: target.spaceId,
    groupId: target.groupId,
    kind: body.kind,
    name: body.name,
    host: body.host,
    username: body.username,
    secretEnc: encryptSecret(body.token, 'credentials', credentialAad(id)),
    last4: last4(body.token),
    lastUsedAt: null,
    createdAt: now,
    updatedAt: now,
  }
  const { credentials } = useCollections()
  try {
    await credentials.insertOne(doc)
  } catch (error) {
    if (isDuplicateKey(error)) nameTaken(body.name)
    throw error
  }
  // deleteGroup marks the group before it counts its documents: either it counted this credential or the mark is seen here.
  if (target.groupId !== null && !(await isLiveGroup(target.groupId))) {
    await credentials.deleteOne({ _id: id })
    throw apiError('notFound', 'group not found')
  }
  return representation(doc)
}

/** `{credentialId}`: a credential of a space the caller can access (admins: any), else 404. */
export async function loadCredential(principal: UserPrincipal, credentialId: string): Promise<CredentialDoc> {
  return loadOwned(useCollections().credentials, credentialId.toLowerCase(), principal, { what: 'credential' })
}

/** updateCredential of `current` (loaded with loadCredential before the body is read, so an unknown id is 404 first). */
export async function updateCredential(current: CredentialDoc, body: UpdateCredentialBody): Promise<Credential> {
  const { credentials } = useCollections()
  // Otherwise anyone holding an API key of someone with access could point the stored token at a host they control.
  if (body.host !== undefined && body.host !== current.host && body.token === undefined) {
    throw validationError([{ path: 'token', message: 'is required when the host changes' }], 'changing the host of a credential requires its token again')
  }
  const set: Partial<CredentialDoc> = { updatedAt: new Date() }
  if (body.name !== undefined) set.name = body.name
  if (body.host !== undefined) set.host = body.host
  if (body.username !== undefined) set.username = body.username
  if (body.token !== undefined) {
    set.secretEnc = encryptSecret(body.token, 'credentials', credentialAad(current._id))
    set.last4 = last4(body.token)
  }
  try {
    // Conditional on the space, so a credential moved meanwhile is not changed by someone of its old space.
    const updated = await credentials.findOneAndUpdate({ _id: current._id, spaceId: current.spaceId }, { $set: set }, { returnDocument: 'after' })
    if (!updated) throw apiError('notFound', 'credential not found')
    return await representation(updated)
  } catch (error) {
    if (isDuplicateKey(error)) nameTaken(body.name)
    throw error
  }
}

export async function deleteCredential(principal: UserPrincipal, credentialId: string): Promise<void> {
  const current = await loadCredential(principal, credentialId)
  const result = await useCollections().credentials.deleteOne({ _id: current._id, spaceId: current.spaceId })
  if (result.deletedCount === 0) throw apiError('notFound', 'credential not found')
}

/**
 * moveCredential (docs/api.md §4.5): rebinds `current` (loaded with loadCredential) to another space the caller may
 * create in (`group`; null: the caller's personal space). Metadata only: the token stays encrypted as it is. No-op when it is already there.
 * 409 alreadyExists when the name is taken in the target space; 409 invalidState while a task outside the target space
 * references the credential for git pulls (`details.tasks`, a count). Writes `credential.moved` into the new space.
 */
export async function moveCredential(principal: UserPrincipal, current: CredentialDoc, group: string | null): Promise<Credential> {
  const { credentials, tasks } = useCollections()
  const target = await resolveTargetSpace(principal, group)
  if (target.spaceId === current.spaceId) return representation(current)
  const referencing = await tasks.countDocuments({ 'source.git.credentialId': current._id, spaceId: { $ne: target.spaceId } })
  if (referencing > 0) {
    throw apiError(
      'invalidState',
      `${referencing} ${referencing === 1 ? 'task' : 'tasks'} outside the target space pull with this credential; move those tasks or switch them to another credential first`,
      { tasks: referencing },
    )
  }
  let moved: CredentialDoc | null
  try {
    moved = await credentials.findOneAndUpdate(
      { _id: current._id, spaceId: current.spaceId },
      { $set: { spaceId: target.spaceId, groupId: target.groupId, updatedAt: new Date() } },
      { returnDocument: 'after' },
    )
  } catch (error) {
    if (isDuplicateKey(error)) nameTaken(current.name)
    throw error
  }
  if (!moved) throw apiError('notFound', 'credential not found')
  if (target.groupId !== null && !(await isLiveGroup(target.groupId))) {
    await credentials
      .updateOne({ _id: current._id, spaceId: target.spaceId }, { $set: { spaceId: current.spaceId, groupId: current.groupId, updatedAt: new Date() } })
      .catch((error: unknown) => useLogger('credentials').warn('rolling back a credential move failed', { credentialId: current._id, err: error }))
    throw apiError('notFound', 'group not found')
  }
  await writeEvent({
    type: 'credential.moved',
    level: 'info',
    userId: moved.userId,
    spaceId: moved.spaceId,
    groupId: moved.groupId,
    message: `credential ${moved.name} moved`,
    data: { credentialId: moved._id, from: { groupId: current.groupId }, to: { groupId: moved.groupId }, by: principal.user.id },
  })
  return representation(moved)
}

// ── use by git helpers ──────────────────────────────────────────────────────

export interface GitCredentialEnv {
  env: Record<string, string>
  /** values that must never appear in messages */
  secrets: string[]
}

/** GIT_CONFIG_* variables that send `Authorization: Basic <base64(username:token)>` to exactly `host` (editor.md §9.7). */
export function gitCredentialEnv(host: string, username: string, token: string): GitCredentialEnv {
  const basic = Buffer.from(`${username}:${token}`, 'utf8').toString('base64')
  return {
    env: {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    },
    secrets: [token, basic],
  }
}

/**
 * Loads a credential of the space `spaceId` (the task's space: a group task uses only the group's credentials, a
 * personal task only its owner's) for a git URL host: another space's credential is 404, and the credential's host
 * must equal the URL host exactly (otherwise 400 badRequest, so a token is never sent elsewhere). Decrypts the token
 * just before use and records `lastUsedAt`.
 */
export async function credentialForGit(spaceId: string, credentialId: string, urlHost: string): Promise<GitCredentialEnv> {
  const { credentials } = useCollections()
  const doc = await credentials.findOne({ _id: credentialId, spaceId })
  if (!doc) throw apiError('notFound', 'credential not found')
  if (doc.host !== urlHost) {
    throw apiError('badRequest', `credential ${doc.name} is for host ${doc.host}, not ${urlHost}`)
  }
  let token: string
  try {
    token = decryptSecret(doc.secretEnc, 'credentials', credentialAad(doc._id))
  } catch (error) {
    if (error instanceof SecretDecryptionError) {
      throw apiError('badRequest', `credential ${doc.name} can no longer be decrypted (SCANTOR_SECRET changed); set its token again`)
    }
    throw error
  }
  await credentials.updateOne({ _id: doc._id }, { $set: { lastUsedAt: new Date() } })
  return gitCredentialEnv(doc.host, doc.username, token)
}
