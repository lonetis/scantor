import type { Locator, Page, Request } from '@playwright/test'
import type { Page as ListPage, ItemList } from '#shared/types/common'
import type { Credential } from '#shared/types/credentials'
import type { Group } from '#shared/types/groups'
import type { ScanSummary } from '#shared/types/scans'
import type { Script } from '#shared/types/scripts'
import type { Task, UploadTaskResult } from '#shared/types/tasks'
import type { Upload } from '#shared/types/uploads'
import { ApiError, ok, type ApiClient } from '../helpers/api-client'
import { env } from '../helpers/env'
import { cancelAndDeleteScan } from '../helpers/scans'
import { deleteScriptAndWait } from '../helpers/scripts'
import { exampleTaskDir, packTask, waitForRevision, type UploadedTask } from '../helpers/tasks'
import {
  deleteOwnScans,
  expectToast,
  gotoApp,
  PENDING_SETTINGS,
  reloadApp,
  row,
  sharedTask,
  shieldFromNetworkChanges,
  startOwnScan,
  trackOwnScan,
  uTable,
} from '../helpers/ui-scans-kit'
import {
  alertBox,
  createCredential,
  deleteTaskAndWait,
  freshTenantHandle,
  nodeRouted,
  openPage,
  reloadPage,
  revisitTab,
  stopEditorAndWait,
  waitForEditorState,
} from '../helpers/ui-shell-tasks'
import { expect, test as base, unique } from '../fixtures'

// Groups in the dashboard for their members (docs/ui.md §5.5–§5.13, §5.17, §5.19, §5.21–§5.25): the group filter of the
// tasks, scripts and scans lists, group badges and the "Created by" column, the group select of the create forms and of
// the new-scan form, the move dialogs, the account's groups and the editor's restart notice. Every test creates its own
// group (the admin adds the worker's tenants), and its cleanup moves what the group still holds into the tenant's
// personal space before it deletes the group, so the tenants are members only while a test runs.

const test = base

// Real editors run only for fresh users (an editor is account-level state, docs/testing.md §9), with the requests of the
// dashboard and the editor sent from Node except their documents, like ui/editor.spec.ts.
const editorTest = base.extend({
  freshUserHandle: freshTenantHandle,
  context: nodeRouted({ documents: false, origins: [env.editorUrl] }),
})

/** A ready revision of tasks/echo: an image build queued behind the stack's other builds. */
const BUILD_TIMEOUT_MS = 300_000

// ── groups ──────────────────────────────────────────────────────────────────────────────────────────────

async function createGroup(adminApi: ApiClient, memberIds: string[], body: Record<string, unknown> = {}): Promise<Group> {
  return ok(await adminApi.call<Group>('createGroup', { body: { name: unique('grp'), memberIds, ...body } }), 'createGroup')
}

/** Moves a resource into the member's personal space; false when the name is taken there (409 alreadyExists). */
async function moveOut(memberApi: ApiClient, operationId: string, path: Record<string, string>): Promise<boolean> {
  const response = await memberApi.call(operationId, { path, body: { group: null } })
  if (response.status === 409) return false
  if (response.status !== 200 && response.status !== 404) throw new ApiError(`${operationId} ${JSON.stringify(path)}`, response)
  return true
}

/** Deletes something a cleanup moved out of a group; whatever stays (a task a scan still holds) goes with the tenant. */
async function deleteQuietly(api: ApiClient, operationId: string, path: Record<string, string>): Promise<void> {
  await api.call(operationId, { path }).catch(() => undefined)
}

/**
 * Empties a group the test created and deletes it. Tasks, scripts and scans move into the personal space of `memberApi`
 * (a member; moves are synchronous) and are deleted there without waiting for their jobs (a task or script whose name is
 * taken there is deleted in the group instead, waiting for its job), uploads and credentials are deleted, and then the
 * group (202, or 404 when it is gone). A scan that is being deleted keeps the group in use until its job ends, so a 409
 * groupInUse is retried for a while.
 */
async function disposeGroup(adminApi: ApiClient, memberApi: ApiClient, group: Group): Promise<void> {
  const query = { group: group.id, limit: 200 }
  for (const scan of ok(await adminApi.call<ListPage<ScanSummary>>('listScans', { query }), 'listScans').items) {
    if (scan.state === 'deleting' || scan.state === 'deleted') continue
    await moveOut(memberApi, 'moveScan', { scanId: scan.id })
    await cancelAndDeleteScan(memberApi, scan.id).catch(() => undefined)
  }
  for (const task of ok(await adminApi.call<ListPage<Task>>('listTasks', { query }), 'listTasks').items) {
    if (await moveOut(memberApi, 'moveTask', { task: task.id })) await deleteQuietly(memberApi, 'deleteTask', { task: task.id })
    else await deleteTaskAndWait(memberApi, task.id)
  }
  for (const script of ok(await adminApi.call<ListPage<Script>>('listScripts', { query }), 'listScripts').items) {
    if (await moveOut(memberApi, 'moveScript', { script: script.id })) await deleteQuietly(memberApi, 'deleteScript', { script: script.id })
    else await deleteScriptAndWait(memberApi, script.id)
  }
  for (const upload of ok(await adminApi.call<ListPage<Upload>>('listUploads', { query }), 'listUploads').items) {
    await deleteQuietly(adminApi, 'deleteUpload', { uploadId: upload.id })
  }
  for (const credential of ok(await adminApi.call<ItemList<Credential>>('listCredentials', { query: { group: group.id } }), 'listCredentials').items) {
    await deleteQuietly(adminApi, 'deleteCredential', { credentialId: credential.id })
  }
  const deadline = Date.now() + 120_000
  for (;;) {
    const response = await adminApi.call('deleteGroup', { path: { group: group.id } })
    if (response.status === 202 || response.status === 404) return
    if (response.status !== 409 || Date.now() > deadline) throw new ApiError(`deleteGroup ${group.name}`, response)
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
}

async function createTaskIn(api: ApiClient, name: string, group: Group | null): Promise<Task> {
  const body = { name, language: 'python', template: 'single', ...(group ? { group: group.id } : {}) }
  return ok(await api.call<Task>('createTask', { body }), 'createTask')
}

async function createScriptIn(api: ApiClient, name: string, group: Group | null): Promise<Script> {
  return ok(await api.call<Script>('createScript', { body: { name, ...(group ? { group: group.id } : {}) } }), 'createScript')
}

/** tasks/echo uploaded into the group under `name` with a published revision, built until ready. */
async function publishInGroup(api: ApiClient, group: Group, name: string): Promise<UploadedTask> {
  const uploaded = ok(
    await api.call<UploadTaskResult>('uploadTask', {
      body: await packTask(exampleTaskDir('echo'), { name }),
      headers: { 'Content-Type': 'application/gzip' },
      query: { group: group.id, publish: true, wait: 120 },
    }),
    'uploadTask',
  )
  expect(uploaded.task.groupId).toBe(group.id)
  const revision = await waitForRevision(api, uploaded.task.id, uploaded.revision!.id, BUILD_TIMEOUT_MS)
  expect(revision.state, JSON.stringify(revision.errors)).toBe('ready')
  return { task: uploaded.task, revision }
}

// ── page parts ──────────────────────────────────────────────────────────────────────────────────────────

/** USelectMenu triggers are buttons named by their aria-label (the group filter, the group select). */
const selectMenu = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true })

/** A group badge that links to the list of one kind filtered to the group. */
const groupLink = (scope: Page | Locator, group: Group) => scope.getByRole('link', { name: `Group ${group.name}`, exact: true })

/** The cell of a table row in the column with this header (the columns depend on the viewer and the rows). */
async function columnCell(table: Locator, tableRow: Locator, header: string): Promise<Locator> {
  const headers = await table.locator('thead th').allInnerTexts()
  const index = headers.findIndex((text) => text.trim() === header)
  if (index < 0) throw new Error(`no column ${header} in ${JSON.stringify(headers)}`)
  return tableRow.locator('td').nth(index)
}

/** The value of a definition (`<dt>label</dt><dd>…</dd>`) inside a scope. */
const definition = (scope: Page | Locator, label: string) =>
  scope.locator('dt', { hasText: new RegExp(`^${label}$`) }).locator('xpath=following-sibling::dd[1]')

/** A card of a detail page by its section label. */
const card = (page: Page, label: string) => page.locator('p.section-label', { hasText: new RegExp(`^${label}$`) }).locator('xpath=..')

function isList(request: Request, path: string, param: string, values: string[]): boolean {
  const url = new URL(request.url())
  return request.method() === 'GET' && url.pathname === path && values.includes(url.searchParams.get(param) ?? '')
}

/** Picks an option of the open select by its label (a group's option also names its member count). */
async function pick(page: Page, select: Locator, option: string | RegExp): Promise<void> {
  await select.click()
  await page.getByRole('option', { name: option }).first().click()
}

/** The new-task wizard's scaffold path: Python, a custom schedule, the name, "Create task". */
async function scaffoldWithWizard(page: Page, name: string): Promise<void> {
  await page
    .getByRole('list', { name: 'Task source' })
    .getByRole('button', { name: /^From a scaffold/ })
    .click()
  await page.getByRole('list', { name: 'Languages' }).getByRole('button').filter({ hasText: 'Python' }).click()
  await page.getByRole('list', { name: 'Templates' }).getByRole('button', { name: 'Use a custom schedule' }).click()
  await page.getByRole('textbox', { name: 'Name' }).fill(name)
  await page.getByRole('button', { name: 'Create task' }).click()
}

test.describe('groups of a member', () => {
  // Chromium aborts in-flight requests whenever the inner dockerd changes networks (helpers/ui-scans-kit.ts).
  test.beforeEach(async ({ page }) => shieldFromNetworkChanges(page))
  test.afterEach(deleteOwnScans)

  test(
    'the wizard creates a task in a group; the tasks list filters by group and shows group badges and creators; the account lists the groups',
    { tag: ['@UI-GROUP-001', '@UI-GROUP-002', '@UI-GROUP-003', '@UI-GROUP-006'] },
    async ({ page, user, api, otherUser, otherApi, adminApi, tasks }) => {
      const group = await createGroup(adminApi, [user.id, otherUser.id], { description: 'shared by the test' })
      const prefix = unique('gtask')
      try {
        const theirs = await createTaskIn(otherApi, `${prefix}-theirs`, group)
        const personal = await createTaskIn(api, `${prefix}-mine`, null)
        tasks.track(personal.name)

        // The account lists the groups as badges linking to the group's tasks.
        await gotoApp(page, '/account')
        const groups = definition(page, 'Groups')
        await expect(groupLink(groups, group)).toHaveAttribute('href', `/tasks?group=${group.id}`)

        // `?group=` preselects the group of the wizard; the task is created in the group space.
        await gotoApp(page, `/tasks/new?group=${group.id}`)
        await expect(selectMenu(page, 'Group')).toContainText(group.name)
        const ours = `${prefix}-ours`
        await scaffoldWithWizard(page, ours)
        await expect(page).toHaveURL((url) => /^\/tasks\/[0-9a-f-]{36}$/.test(url.pathname) && url.searchParams.get('created') === '1')
        const created = ok(await api.getTask(new URL(page.url()).pathname.split('/').pop()!), 'getTask')
        expect(created).toMatchObject({ name: ours, groupId: group.id, group: { id: group.id, name: group.name }, ownerId: null, userId: user.id })
        await expect(groupLink(page, group).first()).toHaveAttribute('href', `/tasks?group=${group.id}`)
        const source = card(page, 'Source')
        await expect(groupLink(source, group)).toBeVisible()
        await expect(definition(source, 'Created')).toContainText('by you')
        // A name the group holds already is refused, and the message names the group.
        await gotoApp(page, `/tasks/new?group=${group.id}`)
        await expect(selectMenu(page, 'Group')).toContainText(group.name)
        await scaffoldWithWizard(page, theirs.name)
        await expect(page.getByText(`A task with this name already exists in ${group.name}.`)).toBeVisible()

        // The list shows every space by default, with the group column and, for group rows, who created them.
        await gotoApp(page, '/tasks')
        const table = uTable(page, 'Tasks')
        const filter = selectMenu(page, 'Filter by group')
        await expect(filter).toContainText('All spaces')
        await page.getByRole('textbox', { name: 'Search tasks' }).fill(prefix)
        await expect(table.locator('tbody tr[data-row-id]')).toHaveCount(3)
        await expect(table.getByRole('columnheader', { name: 'Created by', exact: true })).toBeVisible()
        await expect(groupLink(row(table, theirs.id), group)).toHaveAttribute('href', `/tasks?group=${group.id}`)
        await expect(row(table, personal.id).getByTestId('personal-badge')).toHaveText('personal')
        await expect(await columnCell(table, row(table, theirs.id), 'Created by')).toHaveText(otherUser.name)
        await expect(await columnCell(table, row(table, created.id), 'Created by')).toHaveText('you')
        await expect(await columnCell(table, row(table, personal.id), 'Created by')).toHaveText('you')

        // One group: listTasks?group=<id>, kept in the address bar.
        const byGroup = page.waitForRequest((request) => isList(request, '/api/tasks', 'group', [group.id]))
        await pick(page, filter, group.name)
        await byGroup
        await expect(page).toHaveURL((url) => url.searchParams.get('group') === group.id)
        await expect(row(table, theirs.id)).toBeVisible()
        await expect(row(table, created.id)).toBeVisible()
        await expect(row(table, personal.id)).toHaveCount(0)
        // The personal space: listTasks?userId=<caller>.
        const byPersonal = page.waitForRequest((request) => isList(request, '/api/tasks', 'userId', [user.id]))
        await pick(page, filter, /^Personal$/)
        await byPersonal
        await expect(page).toHaveURL((url) => url.searchParams.get('group') === 'personal')
        await expect(row(table, personal.id)).toBeVisible()
        await expect(row(table, theirs.id)).toHaveCount(0)

        // A link with the group's name preselects the group.
        await gotoApp(page, `/tasks?group=${group.name}`)
        await expect(filter).toContainText(group.name)
        await page.getByRole('textbox', { name: 'Search tasks' }).fill(prefix)
        await expect(row(table, theirs.id)).toBeVisible()
        await expect(row(table, personal.id)).toHaveCount(0)
      } finally {
        await disposeGroup(adminApi, api, group)
      }
    },
  )

  test(
    'a script is created in a group with ?group=; the scripts list filters by group',
    { tag: ['@UI-GROUP-001', '@UI-GROUP-002', '@UI-GROUP-003'] },
    async ({ page, user, api, adminApi }) => {
      const group = await createGroup(adminApi, [user.id])
      const prefix = unique('gscript')
      const personal = await createScriptIn(api, `${prefix}-mine`, null)
      try {
        await gotoApp(page, `/scripts/new?group=${group.id}`)
        await expect(selectMenu(page, 'Group')).toContainText(group.name)
        await expect(page.getByRole('region', { name: 'Upload a script with the CLI' })).toContainText(`scantor scripts push my-script --group ${group.name}`)
        const name = `${prefix}-ours`
        await page.getByLabel('Name').fill(name)
        await page.getByRole('button', { name: 'Create script', exact: true }).click()
        await expect(page).toHaveURL((url) => /^\/scripts\/[0-9a-f-]{36}$/.test(url.pathname) && url.searchParams.get('created') === '1')
        const script = ok(await api.call<Script>('getScript', { path: { script: new URL(page.url()).pathname.split('/').pop()! } }), 'getScript')
        expect(script).toMatchObject({ name, groupId: group.id, group: { id: group.id, name: group.name }, ownerId: null })
        await expect(groupLink(page, group).first()).toHaveAttribute('href', `/scripts?group=${group.id}`)
        await expect(definition(card(page, 'Source'), 'Created')).toContainText('by you')

        // A taken name names the group.
        await gotoApp(page, `/scripts/new?group=${group.id}`)
        await expect(selectMenu(page, 'Group')).toContainText(group.name)
        await page.getByLabel('Name').fill(name)
        await page.getByRole('button', { name: 'Create script', exact: true }).click()
        await expect(page.getByText(`A script with this name already exists in ${group.name}.`, { exact: true })).toBeVisible()

        // The list filtered to the group (from the badge's link) shows the group's script, not the personal one.
        const byGroup = page.waitForRequest((request) => isList(request, '/api/scripts', 'group', [group.id]))
        await gotoApp(page, `/scripts?group=${group.id}`)
        await byGroup
        const table = uTable(page, 'Scripts')
        await expect(selectMenu(page, 'Filter by group')).toContainText(group.name)
        await expect(row(table, script.id)).toBeVisible()
        await expect(row(table, personal.id)).toHaveCount(0)
        await expect(groupLink(row(table, script.id), group)).toHaveAttribute('href', `/scripts?group=${group.id}`)
        await expect(await columnCell(table, row(table, script.id), 'Created by')).toHaveText('you')
        await pick(page, selectMenu(page, 'Filter by group'), 'All spaces')
        await expect(page).toHaveURL((url) => !url.searchParams.has('group'))
        await page.getByRole('textbox', { name: 'Search scripts' }).fill(prefix)
        await expect(row(table, personal.id)).toBeVisible()
        await expect(row(table, script.id)).toBeVisible()
      } finally {
        await deleteQuietly(api, 'deleteScript', { script: personal.id })
        await disposeGroup(adminApi, api, group)
      }
    },
  )

  test(
    "the new-scan form starts a scan in the group of the revision's task, or in the personal space with ?group=personal",
    { tag: ['@UI-GROUP-004', '@UI-GROUP-001', '@UI-GROUP-002'] },
    async ({ page, user, api, adminApi, openapi }) => {
      test.setTimeout(BUILD_TIMEOUT_MS + 180_000)
      const group = await createGroup(adminApi, [user.id])
      try {
        const echo = await publishInGroup(api, group, unique('gscan'))
        const ref = `${group.name}/${echo.task.name}`
        expect(echo.revision.ref).toBe(`${ref}@1`)
        // The form's starts never get a worker: the node selector of PENDING_SETTINGS matches no node.
        const started: Record<string, unknown>[] = []
        await page.route('**/api/scans', async (route) => {
          if (route.request().method() !== 'POST') return route.fallback()
          const sent = route.request().postDataJSON() as Record<string, unknown>
          started.push(sent)
          await route.fallback({
            postData: JSON.stringify({ ...sent, settings: { ...((sent.settings as Record<string, unknown>) ?? {}), ...PENDING_SETTINGS } }),
          })
        })

        // A qualified ?revision= resolves the group's task; the group defaults to the task's group.
        await gotoApp(page, `/scans/new?revision=${encodeURIComponent(`${ref}@latest`)}`)
        await expect(page.getByRole('link', { name: `${ref}@1` })).toHaveAttribute('href', `/tasks/${echo.task.id}/revisions/1`)
        await expect(page.getByRole('heading', { name: '2 · Name and group' })).toBeVisible()
        await expect(selectMenu(page, 'Group')).toContainText(group.name)
        await expect(page.getByText(new RegExp(`^${ref}@1 · ${group.name} · \\d+ × \\d+`))).toBeVisible()
        const name = unique('group-scan')
        await page.getByLabel('Name', { exact: true }).fill(name)
        await page.getByRole('button', { name: 'Start scan' }).click()
        await page.waitForURL(/\/scans\/[0-9a-f-]{36}$/)
        expect(started.at(-1)).toMatchObject({ revision: echo.revision.id, group: group.id })
        const scanId = new URL(page.url()).pathname.split('/').pop()!
        const scan = ok(await api.getScan(scanId), 'getScan')
        expect(scan).toMatchObject({ name, groupId: group.id, group: { id: group.id, name: group.name }, ownerId: null })
        const header = page.locator('header').filter({ has: page.getByRole('button', { name: 'Copy scan id' }) })
        await expect(groupLink(header, group)).toHaveAttribute('href', `/scans?group=${group.id}`)
        await expect(header).toContainText('Created by you')

        // The scans list filtered to the group (a link with the group's name) shows the scan with its group and creator.
        await gotoApp(page, `/scans?group=${group.name}`)
        const filter = selectMenu(page, 'Filter by group')
        await expect(filter).toContainText(group.name)
        const table = uTable(page, 'Scans')
        await expect(row(table, scanId)).toBeVisible()
        await expect(groupLink(row(table, scanId), group)).toBeVisible()
        await expect(await columnCell(table, row(table, scanId), 'Created by')).toHaveText('you')

        // ?group=personal starts the scan of the group's revision in the personal space.
        await gotoApp(page, `/scans/new?revision=${encodeURIComponent(`${ref}@latest`)}&group=personal`)
        await expect(selectMenu(page, 'Group')).toContainText('Personal')
        await expect(page.getByText(new RegExp(`^${ref}@1 · personal · `))).toBeVisible()
        await page.getByLabel('Name', { exact: true }).fill(unique('personal-scan'))
        await page.getByRole('button', { name: 'Start scan' }).click()
        await page.waitForURL((url) => /^\/scans\/[0-9a-f-]{36}$/.test(url.pathname) && !url.pathname.endsWith(scanId))
        const personalId = new URL(page.url()).pathname.split('/').pop()!
        trackOwnScan(user, openapi, personalId)
        expect(started.at(-1)).toMatchObject({ revision: echo.revision.id, group: null })
        expect(ok(await api.getScan(personalId), 'getScan')).toMatchObject({ groupId: null, group: null, ownerId: user.id })
        await expect(page.locator('header').getByTestId('personal-badge')).toHaveText('personal')
      } finally {
        await disposeGroup(adminApi, api, group)
      }
    },
  )

  test(
    '"Move task" and "Move script" move into a group and back; a taken name in the target stays in the dialog',
    { tag: ['@UI-GROUP-005', '@UI-GROUP-002'] },
    async ({ page, user, api, adminApi }) => {
      const group = await createGroup(adminApi, [user.id])
      const name = unique('gmove')
      const task = await createTaskIn(api, name, null)
      const script = await createScriptIn(api, unique('gmove-script'), null)
      let duplicate: Task | null = null
      try {
        await gotoApp(page, `/tasks/${task.id}`)
        await page.getByRole('button', { name: 'Move task', exact: true }).click()
        let dialog = page.getByRole('dialog', { name: `Move task ${name}` })
        await expect(dialog).toContainText('The task folder moves to the target workspace with its revisions, test runs and bundles.')
        // The current space is listed but cannot be chosen; the first other space is preselected.
        const target = selectMenu(dialog, 'Move to')
        await expect(target).toContainText(group.name)
        await target.click()
        const current = page.getByRole('option', { name: 'Personal (current)' })
        await expect
          .poll(async () => (await current.getAttribute('data-disabled')) !== null || (await current.getAttribute('aria-disabled')) === 'true')
          .toBe(true)
        await page.getByRole('option', { name: group.name }).click()
        const moved = page.waitForResponse((response) => response.url().endsWith(`/api/tasks/${task.id}/move`))
        await dialog.getByRole('button', { name: 'Move task', exact: true }).click()
        expect((await moved).request().postDataJSON()).toEqual({ group: group.id })
        await expectToast(page, `Task ${name} moved to ${group.name}`)
        await expect(dialog).toBeHidden()
        await expect(groupLink(page, group).first()).toHaveAttribute('href', `/tasks?group=${group.id}`)
        expect(ok(await api.getTask(task.id), 'getTask')).toMatchObject({ groupId: group.id, ownerId: null })

        // Back to the personal space, where a task of the same name exists by now: the conflict stays in the dialog.
        duplicate = await createTaskIn(api, name, null)
        await page.getByRole('button', { name: 'Move task', exact: true }).click()
        dialog = page.getByRole('dialog', { name: `Move task ${name}` })
        await expect(selectMenu(dialog, 'Move to')).toContainText('Personal')
        await dialog.getByRole('button', { name: 'Move task', exact: true }).click()
        const problem = alertBox(dialog, 'The task could not be moved')
        await expect(problem).toContainText(`A task named ${name} already exists in your personal space.`)
        await expect(dialog).toBeVisible()
        // Once the duplicate is gone (its taskDelete job frees the name), the move succeeds.
        await deleteTaskAndWait(api, duplicate.id)
        duplicate = null
        await dialog.getByRole('button', { name: 'Move task', exact: true }).click()
        await expectToast(page, `Task ${name} moved to your personal space`)
        await expect(groupLink(page, group)).toHaveCount(0)
        expect(ok(await api.getTask(task.id), 'getTask')).toMatchObject({ groupId: null, ownerId: user.id })

        // A script moves the same way.
        await gotoApp(page, `/scripts/${script.id}`)
        await page.getByRole('button', { name: 'Move script', exact: true }).click()
        dialog = page.getByRole('dialog', { name: `Move script ${script.name}` })
        await expect(dialog).toContainText('Scripts read only scans of their own space.')
        await expect(selectMenu(dialog, 'Move to')).toContainText(group.name)
        await dialog.getByRole('button', { name: 'Move script', exact: true }).click()
        await expectToast(page, `Script ${script.name} moved to ${group.name}`)
        await expect(groupLink(page, group).first()).toHaveAttribute('href', `/scripts?group=${group.id}`)
        expect(ok(await api.call<Script>('getScript', { path: { script: script.id } }), 'getScript').groupId).toBe(group.id)
      } finally {
        if (duplicate) await deleteTaskAndWait(api, duplicate.id).catch(() => undefined)
        await disposeGroup(adminApi, api, group)
        await deleteQuietly(api, 'deleteTask', { task: task.id })
        await deleteQuietly(api, 'deleteScript', { script: script.id })
      }
    },
  )

  test(
    '"Move scan" and "Move credential" move into a group; the credentials page shows one space at a time',
    { tag: ['@UI-GROUP-005', '@UI-GROUP-007'] },
    async ({ page, user, api, adminApi, openapi }) => {
      const group = await createGroup(adminApi, [user.id])
      const credentialName = unique('gcred')
      let credential: Credential | null = null
      try {
        const throws = await sharedTask(user, openapi, 'throws')
        const scan = await startOwnScan(user, openapi, { revision: throws.revision.id, name: unique('gmove-scan'), settings: PENDING_SETTINGS })
        await gotoApp(page, `/scans/${scan.id}`)
        await page.getByRole('toolbar', { name: 'Scan controls' }).getByRole('button', { name: 'Move scan', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: `Move scan ${scan.name}` })
        await expect(dialog).toContainText('The scan moves with its analyses, workers, exports and events.')
        await expect(selectMenu(dialog, 'Move to')).toContainText(group.name)
        await dialog.getByRole('button', { name: 'Move scan', exact: true }).click()
        await expectToast(page, `Scan ${scan.name} moved to ${group.name}`)
        const header = page.locator('header').filter({ has: page.getByRole('button', { name: 'Copy scan id' }) })
        await expect(groupLink(header, group)).toHaveAttribute('href', `/scans?group=${group.id}`)
        expect(ok(await api.getScan(scan.id), 'getScan')).toMatchObject({ groupId: group.id, ownerId: null })

        // Credentials: the page shows the personal space first, a moved credential leaves it for the group's view.
        credential = await createCredential(api, { name: credentialName, host: 'git.example.test', token: 'tok-group-move-1' })
        await gotoApp(page, '/account/credentials')
        const filter = selectMenu(page, 'Filter by group')
        await expect(filter).toContainText('Personal')
        await expect(page.getByText('Credentials of your personal space.')).toBeVisible()
        const credentials = page.getByLabel('Git credentials', { exact: true })
        await expect(credentials.getByText(credentialName)).toBeVisible()
        await page.getByRole('button', { name: `Move credential ${credentialName}` }).click()
        const move = page.getByRole('dialog', { name: `Move credential ${credentialName}` })
        await expect(move).toContainText('Only tasks of the target space can pull with the credential')
        await move.getByRole('button', { name: 'Move credential', exact: true }).click()
        await expectToast(page, `Credential ${credentialName} moved to ${group.name}`)
        await expect(credentials.getByText(credentialName)).toHaveCount(0)
        await pick(page, filter, group.name)
        await expect(page).toHaveURL((url) => url.searchParams.get('group') === group.id)
        await expect(page.getByText(`Credentials of the group ${group.name}.`)).toBeVisible()
        await expect(credentials.getByText(credentialName)).toBeVisible()
        await expect(credentials.getByText('by you')).toBeVisible()
        await reloadApp(page)
        await expect(filter).toContainText(group.name)
        credential = null
      } finally {
        if (credential) await deleteQuietly(api, 'deleteCredential', { credentialId: credential.id })
        await disposeGroup(adminApi, api, group)
      }
    },
  )
})

// ── the editor of a member ──────────────────────────────────────────────────────────────────────────────

/** code-server's workbench needs the image's first start; a cold start may take a minute. */
const EDITOR_START_MS = 90_000
const GROUPS_ROOT = '/home/coder/groups'

/** Waits until the editor iframe shows code-server's workbench (reloading after a net::ERR_NETWORK_CHANGED, ui/editor.spec.ts). */
async function expectWorkbench(page: Page): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let networkChanged = false
    const onFailed = (request: Request) => {
      if (request.url().startsWith(env.editorUrl) && request.failure()?.errorText.includes('ERR_NETWORK_CHANGED')) networkChanged = true
    }
    page.on('requestfailed', onFailed)
    try {
      await expect(page.locator('iframe[title="Editor"]')).toBeVisible({ timeout: EDITOR_START_MS })
      const workbench = page.frameLocator('iframe[title="Editor"]').locator('.monaco-workbench')
      await expect
        .poll(async () => networkChanged || (await workbench.isVisible()), { timeout: EDITOR_START_MS, message: 'the code-server workbench in the iframe' })
        .toBe(true)
      if (await workbench.isVisible()) return
    } finally {
      page.off('requestfailed', onFailed)
    }
    if (attempt >= 5) throw new Error('the editor iframe failed with net::ERR_NETWORK_CHANGED five times')
    await reloadPage(page)
  }
}

/** The folder code-server opened: the `folder` parameter of the iframe's document once the code was exchanged. */
async function openedFolder(page: Page): Promise<string | null> {
  let folder: string | null = null
  await expect
    .poll(() => {
      const frame = page.frames().find((candidate) => candidate.url().startsWith(env.editorUrl) && !candidate.url().includes('/_auth'))
      folder = frame ? new URL(frame.url()).searchParams.get('folder') : null
      return folder
    })
    .not.toBeNull()
  return folder
}

editorTest.describe('the editor of a member', () => {
  editorTest.use({ pageUser: 'fresh' })

  editorTest(
    'a group joined after the start asks for a restart, which mounts the group workspace and opens its task folder',
    { tag: ['@UI-GROUP-008'] },
    async ({ page, freshUser, freshApi, adminApi }) => {
      editorTest.setTimeout(360_000)
      let group: Group | null = null
      try {
        // The editor runs before the user joins a group: it mounts no group workspace.
        await openPage(page, '/editor')
        await expectWorkbench(page)
        await expect(page.getByTestId('editor-groups')).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Restart editor' })).toHaveCount(0)

        group = await createGroup(adminApi, [freshUser.id])
        const task = await createTaskIn(freshApi, unique('gedit'), group)

        // The next poll (run at once by a tab switch) reports that the groups changed.
        await revisitTab(page)
        await expect(page.getByTestId('editor-restart-notice')).toContainText('Your groups changed')
        await expect(page.getByRole('button', { name: 'Restart editor' })).toBeVisible()

        // The group's task folder is not mounted yet: the page offers the restart instead of opening it.
        const session = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/editor/session')
        await openPage(page, `/editor?task=${task.name}&group=${group.name}`)
        expect((await session).postDataJSON()).toEqual({ open: task.name, group: group.name })
        const notMounted = alertBox(page, `The group ${group.name} is not in the editor yet`)
        await expect(notMounted).toBeVisible()
        await notMounted.getByRole('button', { name: 'Restart editor' }).click()
        const dialog = page.getByRole('dialog', { name: 'Restart editor' })
        await expect(dialog).toContainText('unsaved changes in them are lost')
        await dialog.getByRole('button', { name: 'Restart editor' }).click()

        // The restarted editor mounts the group and opens the task folder of the group workspace.
        await expectWorkbench(page)
        expect(await openedFolder(page)).toBe(`${GROUPS_ROOT}/${group.name}/${task.name}`)
        const status = await waitForEditorState(freshApi, ['running'])
        expect(status).toMatchObject({ groups: [{ id: group.id, name: group.name }], restartRequired: false })
        await revisitTab(page)
        await expect(page.getByTestId('editor-groups')).toHaveText('1 group')
        await expect(page.getByTestId('editor-restart-notice')).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Restart editor' })).toHaveCount(0)
      } finally {
        await stopEditorAndWait(freshApi).catch(() => undefined)
        if (group) await disposeGroup(adminApi, freshApi, group)
      }
    },
  )
})
