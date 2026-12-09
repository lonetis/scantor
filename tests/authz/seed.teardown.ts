import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import type { GroupSummary } from '#shared/types/groups'
import { ApiError } from '../helpers/api-client'
import { deleteMatrixOptOuts, groupPrefix, loadSeed, runFile, seedFile } from '../helpers/authz-seed'
import { deleteGroupAndResources, listAll } from '../helpers/groups'
import { deleteUser } from '../helpers/users'
import { test as teardown } from '../fixtures'

// The `authz-teardown` project (docs/testing.md §8.5): deletes the run's groups with everything in their spaces (group
// resources survive the purge of their creators, so they go first: G and any group a failed case left behind, found by
// the run's name prefix), then tenants A and B, member M and former member X (their purges remove every resource of
// their personal spaces), the admin-only opt-out and opt-out request and the admin's matrix API key, then this run's
// seed and storage-state files. Runs after the `authz` project, also when it failed.

teardown.use({ storageState: { cookies: [], origins: [] } })

teardown('delete the groups and tenants of the authorization matrix', async ({ adminApi }, testInfo) => {
  teardown.setTimeout(300_000)
  const groups = await listAll<GroupSummary>(adminApi, 'listGroups', { q: groupPrefix(testInfo) })
  for (const group of groups.filter((g) => g.name.startsWith(`${groupPrefix(testInfo)}-`))) await deleteGroupAndResources(adminApi, group.id)
  teardown.skip(!existsSync(seedFile(testInfo)), 'the seed did not run')
  const seed = loadSeed(testInfo)
  for (const user of [seed.a, seed.b, seed.m, seed.x]) await deleteUser(adminApi, user.id)
  await deleteMatrixOptOuts(adminApi, { optOutId: seed.optOutId, optOutRequestId: seed.optOutRequestId })
  const key = await adminApi.call('deleteApiKey', { path: { keyId: seed.admin.keyId } })
  if (![200, 204, 404].includes(key.status)) throw new ApiError('deleteApiKey', key)
  for (const name of ['seed', 'a', 'b', 'm', 'x']) await rm(runFile(testInfo, name), { force: true })
})
