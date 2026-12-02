import type { Locator, Page } from '@playwright/test'
import type { Credential } from '#shared/types/credentials'
import type { Group } from '#shared/types/groups'
import { ApiError, ok, type ApiClient } from '../helpers/api-client'
import { env } from '../helpers/env'
import { expectToast } from '../helpers/ui'
import { nodeRoutedContext, openPage, openToastItems, recordApiRequests, workerTenant } from '../helpers/ui-shell-tasks'
import { createUser, deleteUser, type TestUser } from '../helpers/users'
import { expect, test as base, unique } from '../fixtures'

// The worker's tenant under a session file of its own, and the dashboard's requests sent from Node (helpers/ui-shell-tasks.ts).
const test = base.extend({ user: [workerTenant, { scope: 'worker' }], context: nodeRoutedContext })

// The admin pages of groups (docs/ui.md §5.25): the groups list with its search, "New group", the group page with its
// settings, resources and members, and deleting a group, which a group that still holds resources refuses (409
// groupInUse). Every test creates its own groups and users (deleted afterwards) and finds them by their unique names, so
// the other groups of the shared stack never matter.

// The seeded admin's saved session; overriding the storage state also spares the worker's tenant (and its sign-in).
test.use({ role: 'admin', storageState: env.paths.adminState })

const NAME_PROBLEM = 'must be 1–64 lowercase letters, digits or hyphens, starting and ending with a letter or digit'

function groupRow(page: Page, id: string): Locator {
  return page.getByLabel('Groups', { exact: true }).locator(`tr[data-row-id="${id}"]`)
}

function memberRow(page: Page, group: Pick<Group, 'name'>, id: string): Locator {
  return page.getByLabel(`Members of ${group.name}`, { exact: true }).locator(`tr[data-row-id="${id}"]`)
}

/** The count of a resource kind in the Resources card of the group page. */
function resourceCount(page: Page, label: string): Locator {
  return page
    .getByLabel('Resources of the group', { exact: true })
    .locator('dt', { hasText: new RegExp(`^${label}$`) })
    .locator('xpath=following-sibling::dd[1]')
}

async function search(page: Page, text: string): Promise<void> {
  const request = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/groups' && new URL(r.url()).searchParams.get('q') === text)
  await page.getByRole('textbox', { name: 'Search groups' }).fill(text)
  await request
}

async function getGroup(adminApi: ApiClient, groupId: string): Promise<Group> {
  return ok(await adminApi.call<Group>('getGroup', { path: { group: groupId } }), 'getGroup')
}

async function createGroup(adminApi: ApiClient, body: Record<string, unknown> = {}): Promise<Group> {
  return ok(await adminApi.call<Group>('createGroup', { body: { name: unique('grp'), ...body } }), 'createGroup')
}

/** A git credential the admin creates in the group, so the group holds a resource (deleteGroup answers 409 groupInUse). */
async function groupCredential(adminApi: ApiClient, group: Group): Promise<Credential> {
  const body = { kind: 'gitToken', name: unique('grp-cred'), host: 'git.example.test', username: 'x-access-token', token: 'tok-group-4321', group: group.id }
  return ok(await adminApi.call<Credential>('createCredential', { body }), 'createCredential')
}

async function deleteCredential(adminApi: ApiClient, credentialId: string): Promise<void> {
  const response = await adminApi.call('deleteCredential', { path: { credentialId } })
  if (response.status !== 204 && response.status !== 404) throw new ApiError(`deleteCredential ${credentialId}`, response)
}

/** Deletes a group the test created: 202 (a groupDelete job) or 404 when it is gone already. */
async function deleteGroup(adminApi: ApiClient, groupId: string): Promise<void> {
  const response = await adminApi.call('deleteGroup', { path: { group: groupId } })
  if (response.status !== 202 && response.status !== 404) throw new ApiError(`deleteGroup ${groupId}`, response)
}

/** The groups the test created through the UI, found by name. */
async function groupsNamed(adminApi: ApiClient, names: string[]): Promise<Group[]> {
  const found: Group[] = []
  for (const name of names) {
    const response = await adminApi.call<Group>('getGroup', { path: { group: name } })
    if (response.status === 200) found.push(response.body)
  }
  return found
}

test.describe('groups list', () => {
  test(
    '"New group" creates a group with every field and opens it; the list searches by name and a taken name is refused',
    { tag: ['@UI-ADMIN-016'] },
    async ({ page, adminApi }) => {
      const name = unique('new-grp')
      try {
        await openPage(page, '/admin/groups')
        await expect(page).toHaveTitle('Groups · scantor')
        await page.getByRole('button', { name: 'New group', exact: true }).first().click()
        const dialog = page.getByRole('dialog', { name: 'New group' })
        await expect(dialog).toContainText('Add members on the group page after creating it.')

        // An invalid name never reaches the server.
        const requests = recordApiRequests(page)
        const nameInput = dialog.getByRole('textbox', { name: 'Name' })
        await nameInput.fill('Not A Slug')
        await dialog.getByRole('button', { name: 'Create group' }).click()
        await expect(dialog.getByText(NAME_PROBLEM)).toBeVisible()
        expect(requests.filter((request) => request.method === 'POST' && request.url.pathname === '/api/groups')).toHaveLength(0)

        await nameInput.fill(name)
        await dialog.getByRole('textbox', { name: 'Description' }).fill('made in the browser')
        await dialog.getByRole('switch', { name: 'Can run privileged tasks' }).click()
        await expect(dialog).toContainText('Empty uses the instance default.')
        const workerLimit = dialog.getByLabel('Worker limit')
        await workerLimit.fill('3')
        await workerLimit.blur()
        await dialog.getByRole('button', { name: 'Create group' }).click()
        await expectToast(page, `Group ${name} created`)
        await expect(page).toHaveURL((url) => /^\/admin\/groups\/[0-9a-f-]{36}$/.test(url.pathname))
        const groupId = new URL(page.url()).pathname.split('/').pop()!
        await expect(page).toHaveTitle(`${name} · scantor`)
        expect(await getGroup(adminApi, groupId)).toMatchObject({
          id: groupId,
          name,
          description: 'made in the browser',
          canRunPrivileged: true,
          maxWorkers: 3,
          memberCount: 0,
          members: [],
          deleting: false,
        })

        // The list: name with description, members, state and creation; the search asks the server for a name prefix.
        await openPage(page, '/admin/groups')
        await search(page, name)
        const row = groupRow(page, groupId)
        await expect(page.getByLabel('Groups', { exact: true }).locator('tbody tr[data-row-id]')).toHaveCount(1)
        await expect(row.getByRole('link', { name, exact: true })).toHaveAttribute('href', `/admin/groups/${groupId}`)
        await expect(row).toContainText('made in the browser')
        const cells = row.getByRole('cell')
        await expect(cells.nth(1)).toHaveText('0')
        await expect(cells.nth(2)).toHaveText('active')
        await expect(cells.nth(3).locator('time')).toHaveText(/just now|min ago/)
        await search(page, unique('no-such-grp'))
        await expect(page.getByLabel('Groups', { exact: true }).getByText('No groups.')).toBeVisible()

        // A taken name is shown under the field; the dialog stays open.
        await page.getByRole('button', { name: 'New group', exact: true }).first().click()
        await dialog.getByRole('textbox', { name: 'Name' }).fill(name)
        await dialog.getByRole('button', { name: 'Create group' }).click()
        await expect(dialog.getByText('A group with this name already exists.')).toBeVisible()
        await dialog.getByRole('button', { name: 'Cancel' }).click()
        await expect(dialog).toBeHidden()
      } finally {
        for (const group of await groupsNamed(adminApi, [name])) await deleteGroup(adminApi, group.id)
      }
    },
  )

  test(
    'a group that holds resources cannot be deleted; an empty one is deleted after typing its name',
    { tag: ['@UI-ADMIN-019'] },
    async ({ page, adminApi }) => {
      const group = await createGroup(adminApi, { description: 'to be deleted' })
      let credential: Credential | null = await groupCredential(adminApi, group)
      try {
        await openPage(page, '/admin/groups')
        await search(page, group.name)
        await expect(groupRow(page, group.id)).toBeVisible()

        // The list's delete asks for the name, and the server refuses while the group holds a credential.
        await page.getByRole('button', { name: `Group actions for ${group.name}` }).click()
        await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
        let dialog = page.getByRole('dialog', { name: `Delete group ${group.name}` })
        await expect(dialog).toContainText('Only an empty group can be deleted')
        const confirmDelete = dialog.getByRole('button', { name: 'Delete group', exact: true })
        await expect(confirmDelete).toBeDisabled()
        await dialog.getByLabel(`Type ${group.name} to confirm`).fill(group.name)
        await confirmDelete.click()
        const refused = openToastItems(page).filter({ hasText: `Group ${group.name} still holds resources` })
        await expect(refused).toBeVisible()
        await expect(refused).toContainText('1 credential must be moved or deleted first.')
        expect((await getGroup(adminApi, group.id)).deleting).toBe(false)

        // "Open group" leads to the group page, whose "Delete group" stays disabled while the group holds anything.
        await refused.getByRole('button', { name: 'Open group' }).click()
        await expect(page).toHaveURL((url) => url.pathname === `/admin/groups/${group.id}`)
        await expect(resourceCount(page, 'Credentials')).toHaveText('1')
        const deleteButton = page.getByRole('button', { name: 'Delete group', exact: true })
        await expect(deleteButton).toBeDisabled()
        await expect(page.getByText('A group can be deleted once it holds nothing')).toBeVisible()
        await deleteButton.locator('..').hover()
        await expect(page.getByRole('tooltip').filter({ hasText: "Move or delete the group's resources first" }).first()).toBeVisible()
        await page.mouse.move(0, 0)

        // Empty, the group can go: the page refreshes to the new counts and enables "Delete group".
        await deleteCredential(adminApi, credential.id)
        credential = null
        await page.getByRole('button', { name: 'Refresh', exact: true }).click()
        await expect(resourceCount(page, 'Credentials')).toHaveText('0')
        await expect(page.getByText('The group holds no resources and can be deleted.')).toBeVisible()
        await expect(deleteButton).toBeEnabled()
        await deleteButton.click()
        dialog = page.getByRole('dialog', { name: `Delete group ${group.name}` })
        await dialog.getByLabel(`Type ${group.name} to confirm`).fill(group.name)
        await dialog.getByRole('button', { name: 'Delete group', exact: true }).click()
        await expectToast(page, `Group ${group.name} is being deleted`)
        await expect(page).toHaveURL((url) => url.pathname === '/admin/groups')

        // The groupDelete job removes the group; afterwards its page says so.
        await expect.poll(async () => (await adminApi.call('getGroup', { path: { group: group.id } })).status, { timeout: 120_000 }).toBe(404)
        await openPage(page, `/admin/groups/${group.id}`)
        await expect(page.getByText('Group not found', { exact: true })).toBeVisible()
        await expect(page.getByText('It does not exist.', { exact: true })).toBeVisible()
        await expect(page.getByRole('link', { name: 'All groups' })).toHaveAttribute('href', '/admin/groups')
      } finally {
        if (credential) await deleteCredential(adminApi, credential.id)
        await deleteGroup(adminApi, group.id)
      }
    },
  )
})

test.describe('group page', () => {
  test(
    "the settings save only changed fields, and the resources card counts and links the group's resources",
    { tag: ['@UI-ADMIN-017'] },
    async ({ page, adminApi }) => {
      const group = await createGroup(adminApi, { description: 'before', maxWorkers: 2 })
      const credential = await groupCredential(adminApi, group)
      try {
        await openPage(page, `/admin/groups/${group.id}`)
        await expect(page).toHaveTitle(`${group.name} · scantor`)
        await expect(page.getByRole('link', { name: 'Back to groups' })).toHaveAttribute('href', '/admin/groups')
        await expect(page.getByText('0 members', { exact: true })).toBeVisible()

        // The resources of the group space, each linked to its list filtered to the group (uploads have no list).
        for (const [label, count] of [
          ['Tasks', '0'],
          ['Scripts', '0'],
          ['Scans', '0'],
          ['Credentials', '1'],
          ['Uploads', '0'],
        ] as const) {
          await expect(resourceCount(page, label)).toHaveText(count)
        }
        const resources = page.getByLabel('Resources of the group', { exact: true })
        await expect(resources.getByRole('link', { name: 'Tasks', exact: true })).toHaveAttribute('href', `/tasks?group=${group.id}`)
        await expect(resources.getByRole('link', { name: 'Scripts', exact: true })).toHaveAttribute('href', `/scripts?group=${group.id}`)
        await expect(resources.getByRole('link', { name: 'Scans', exact: true })).toHaveAttribute('href', `/scans?group=${group.id}`)
        await expect(resources.getByRole('link', { name: 'Credentials', exact: true })).toHaveAttribute('href', `/account/credentials?group=${group.id}`)
        await expect(resources.getByRole('link', { name: 'Uploads', exact: true })).toHaveCount(0)

        // Settings: filled from the group; "Save group" is enabled only with a change and sends only the changed fields.
        const description = page.getByRole('textbox', { name: 'Description' })
        const privileged = page.getByRole('switch', { name: 'Can run privileged tasks' })
        const workerLimit = page.getByLabel('Worker limit')
        const save = page.getByRole('button', { name: 'Save group', exact: true })
        await expect(description).toHaveValue('before')
        await expect(privileged).not.toBeChecked()
        await expect(workerLimit).toHaveValue('2')
        await expect(save).toBeDisabled()

        await description.fill('after')
        await privileged.click()
        const patched = page.waitForRequest((r) => r.method() === 'PATCH' && new URL(r.url()).pathname === `/api/groups/${group.id}`)
        await save.click()
        expect((await patched).postDataJSON()).toEqual({ description: 'after', canRunPrivileged: true })
        await expectToast(page, `Group ${group.name} saved`)
        await expect(save).toBeDisabled()
        expect(await getGroup(adminApi, group.id)).toMatchObject({ description: 'after', canRunPrivileged: true, maxWorkers: 2 })

        // An emptied description is removed (null); the worker limit takes 0 for unlimited.
        await description.fill('')
        await workerLimit.fill('0')
        await workerLimit.blur()
        const cleared = page.waitForRequest((r) => r.method() === 'PATCH' && new URL(r.url()).pathname === `/api/groups/${group.id}`)
        await save.click()
        expect((await cleared).postDataJSON()).toEqual({ description: null, maxWorkers: 0 })
        await expectToast(page, `Group ${group.name} saved`)
        expect(await getGroup(adminApi, group.id)).toMatchObject({ description: null, canRunPrivileged: true, maxWorkers: 0 })
      } finally {
        await deleteCredential(adminApi, credential.id)
        await deleteGroup(adminApi, group.id)
      }
    },
  )

  test(
    '"Add member" adds a user found by name or email, and removing a member takes a second click',
    { tag: ['@UI-ADMIN-018'] },
    async ({ page, adminApi }) => {
      const users: TestUser[] = []
      let group: Group | undefined
      try {
        users.push(await createUser(adminApi, { prefix: 'grp-ada' }), await createUser(adminApi, { prefix: 'grp-bob' }))
        const [ada, bob] = users as [TestUser, TestUser]
        group = await createGroup(adminApi, { memberIds: [bob.id] })
        const current = group

        await openPage(page, `/admin/groups/${current.id}`)
        await expect(page.getByText('1 member', { exact: true })).toBeVisible()
        const bobRow = memberRow(page, current, bob.id)
        await expect(bobRow.getByRole('cell').nth(0)).toHaveText(bob.name)
        await expect(bobRow.getByRole('cell').nth(1)).toHaveText(bob.email)

        // The picker searches the users (listUsers?q=) and leaves current members out.
        const add = page.getByRole('button', { name: 'Add member', exact: true })
        await expect(add).toBeDisabled()
        await page.getByRole('button', { name: 'User to add', exact: true }).click()
        const searchUsers = page.getByPlaceholder('Name or email…')
        const searched = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/users' && new URL(r.url()).searchParams.get('q') === bob.email)
        await searchUsers.fill(bob.email)
        await searched
        await expect(page.getByRole('option', { name: bob.name })).toHaveCount(0)
        await searchUsers.fill(ada.email)
        await page.getByRole('option', { name: ada.name }).click()
        await expect(page.getByRole('button', { name: 'User to add', exact: true })).toContainText(ada.name)
        const added = page.waitForRequest((r) => r.method() === 'PUT' && new URL(r.url()).pathname === `/api/groups/${current.id}/members/${ada.id}`)
        await add.click()
        await added
        await expectToast(page, `${ada.email} added to ${current.name}`)
        await expect(memberRow(page, current, ada.id)).toContainText(ada.email)
        await expect(page.getByText('2 members', { exact: true })).toBeVisible()
        expect((await getGroup(adminApi, current.id)).members.map((member) => member.id).sort()).toEqual([ada.id, bob.id].sort())

        // Remove: the first click arms the button, the second removes the member.
        await bobRow.getByRole('button', { name: `Remove ${bob.email} from ${current.name}` }).click()
        const confirmRemove = bobRow.getByRole('button', { name: `Confirm removing ${bob.email} from ${current.name}` })
        await expect(confirmRemove).toBeVisible()
        expect((await getGroup(adminApi, current.id)).memberCount).toBe(2)
        await confirmRemove.click()
        await expectToast(page, `${bob.email} removed from ${current.name}`)
        await expect(bobRow).toHaveCount(0)
        expect((await getGroup(adminApi, current.id)).members.map((member) => member.id)).toEqual([ada.id])
      } finally {
        if (group) await deleteGroup(adminApi, group.id)
        for (const user of users) await deleteUser(adminApi, user.id)
      }
    },
  )
})

test.describe('a group marked for deletion', () => {
  test(
    'is read-only on its page and offers "Resume deletion" there and in the list, which deletes the empty group',
    { tag: ['@UI-ADMIN-020'] },
    async ({ page, adminApi, docker }) => {
      const member = await createUser(adminApi, { prefix: 'grp-marked' })
      const group = await createGroup(adminApi, { description: 'marked', memberIds: [member.id] })
      try {
        // White-box: a deletion whose request ended after it marked the group and before it created its job.
        await docker.mongosh(`db.groups.updateOne({ _id: ${JSON.stringify(group.id)} }, { $set: { deletingAt: new Date() } })`, { as: 'root' })
        expect((await getGroup(adminApi, group.id)).deleting).toBe(true)

        // The list marks it "deleting" and its row menu offers "Resume deletion" instead of "Delete".
        await openPage(page, '/admin/groups')
        await search(page, group.name)
        await expect(groupRow(page, group.id).getByRole('cell').nth(2)).toHaveText('deleting')
        await page.getByRole('button', { name: `Group actions for ${group.name}` }).click()
        await expect(page.getByRole('menuitem', { name: 'Resume deletion', exact: true })).toBeEnabled()
        await expect(page.getByRole('menuitem', { name: 'Delete', exact: true })).toHaveCount(0)
        await page.keyboard.press('Escape')

        // Its page says so and changes nothing: settings, "Save group", the user picker, "Add member" and the member's
        // "Remove" are disabled (the server refuses them).
        await groupRow(page, group.id).getByRole('link', { name: group.name, exact: true }).click()
        await expect(page).toHaveURL((url) => url.pathname === `/admin/groups/${group.id}`)
        await expect(page.getByText('This group is being deleted', { exact: true })).toBeVisible()
        await expect(page.getByRole('textbox', { name: 'Description' })).toBeDisabled()
        await expect(page.getByRole('switch', { name: 'Can run privileged tasks' })).toBeDisabled()
        await expect(page.getByLabel('Worker limit')).toBeDisabled()
        await expect(page.getByRole('button', { name: 'Save group', exact: true })).toBeDisabled()
        await expect(page.getByRole('button', { name: 'Add member', exact: true })).toBeDisabled()
        await expect(memberRow(page, group, member.id).getByRole('button', { name: `Remove ${member.email} from ${group.name}` })).toBeDisabled()
        await expect(page.getByRole('button', { name: 'Delete group', exact: true })).toHaveCount(0)

        // "Resume deletion" needs no typed name; the empty group is then deleted.
        await page.getByRole('button', { name: 'Resume deletion', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: `Resume deleting group ${group.name}` })
        await expect(dialog).toContainText('an empty group is deleted')
        await expect(dialog.getByLabel(`Type ${group.name} to confirm`)).toHaveCount(0)
        await dialog.getByRole('button', { name: 'Resume deletion', exact: true }).click()
        await expectToast(page, `Group ${group.name} is being deleted`)
        await expect(page).toHaveURL((url) => url.pathname === '/admin/groups')
        await expect.poll(async () => (await adminApi.call('getGroup', { path: { group: group.id } })).status, { timeout: 120_000 }).toBe(404)
      } finally {
        await deleteGroup(adminApi, group.id)
        await deleteUser(adminApi, member.id)
      }
    },
  )
})
