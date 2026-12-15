import { randomInt, randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import type { OptOutBlocklist, OptOutExportFile } from '#shared/types/opt-outs'
import { ok } from '../helpers/api-client'
import { env } from '../helpers/env'
import {
  exampleDomain,
  FORM_USER_AGENT,
  getOptOut,
  getOptOutRequest,
  insertDocuments,
  listOptOutRequests,
  listOptOuts,
  mustCreateOptOut,
  optOutCleanupFixture,
  submitOptOutRequest,
  type OptOutCleanup,
} from '../helpers/opt-outs'
import { alertBox, expectToastAnywhere, nodeRoutedContext, openPage, patchJsonResponse, recordApiRequests, workerTenant } from '../helpers/ui-shell-tasks'
import { expect, test as base, unique } from '../fixtures'

// The worker's tenant under a session file of its own, and the dashboard's requests sent from Node (helpers/ui-shell-tasks.ts).
const test = base.extend<{ optOuts: OptOutCleanup }>({ user: [workerTenant, { scope: 'worker' }], context: nodeRoutedContext, optOuts: optOutCleanupFixture })

// The opt-outs page of the dashboard (docs/ui.md §5.27): the requests tab with its filter, search, request dialog
// (also through ?request=), approval of a subset with DNS-only domains and the warning of a broad selection, rejection,
// deletion and the bulk deletion of a client block; the opt-out list with its line-by-line add, edit and two-step
// removal, its export links and its import of pasted targets and files; the enforcement tab; the sidebar badge; and
// that a visitor's text is shown as text. Requests come from the form of the shared disclaimer page; every opt-out is a
// domain below `.example` (no address coverage, which would gate placement for the parallel projects; the broad imports
// here are refused before anything is written), and everything a test creates is deleted afterwards.

// The seeded admin's saved session; overriding the storage state also spares the worker's tenant (and its sign-in).
test.use({ role: 'admin', storageState: env.paths.adminState })

const TITLE = 'Opt-outs · scantor'
const SPECIAL = 'private, local and other special-purpose addresses cannot be opted out'
/** The sidebar badges' poll interval (composables/useSidebarCounts.ts). */
const SIDEBAR_POLL_MS = 15_000

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function requestRows(page: Page): Locator {
  return page.getByLabel('Opt-out requests', { exact: true }).locator('tbody tr[data-row-id]')
}

function requestRow(page: Page, id: string): Locator {
  return page.getByLabel('Opt-out requests', { exact: true }).locator(`tr[data-row-id="${id}"]`)
}

function optOutRow(page: Page, id: string): Locator {
  return page.getByLabel('Opt-out list', { exact: true }).locator(`tr[data-row-id="${id}"]`)
}

/** Types into a search box and waits for the list request with that `q`. */
async function search(page: Page, box: string, path: string, text: string): Promise<void> {
  const listed = page.waitForRequest((request) => new URL(request.url()).pathname === path && new URL(request.url()).searchParams.get('q') === text)
  await page.getByRole('textbox', { name: box }).fill(text)
  await listed
}

async function choose(page: Page, combobox: string, option: string): Promise<void> {
  await page.getByRole('combobox', { name: combobox }).click()
  await page.getByRole('option', { name: option, exact: true }).click()
}

/** Opens the row menu of a request and selects an action. */
async function requestAction(page: Page, id: string, action: string | RegExp): Promise<void> {
  await requestRow(page, id)
    .getByRole('button', { name: /^Opt-out request actions for / })
    .click()
  await page.getByRole('menuitem', { name: action, exact: typeof action === 'string' }).click()
}

test.describe('opt-out requests', () => {
  test(
    'the requests tab searches and filters; a request opens with every field; approve a subset, reject and delete',
    { tag: ['@UI-OPTOUT-001'] },
    async ({ page, adminApi, optOuts }) => {
      const marker = unique('ui-requests')
      const [a, b] = [exampleDomain('uia'), exampleDomain('uib')]
      const approveId = await submitOptOutRequest(optOuts, [a, b, 'AS64511'], { name: marker, email: 'noc@example.org', message: 'Please stop scanning us.' })
      const rejectId = await submitOptOutRequest(optOuts, [exampleDomain('uir')], { name: marker })
      const deleteId = await submitOptOutRequest(optOuts, [exampleDomain('uid')], { name: marker })
      const request = ok(await getOptOutRequest(adminApi, approveId), 'getOptOutRequest')

      await openPage(page, '/admin/opt-outs')
      await expect(page).toHaveTitle(TITLE)
      await search(page, 'Search opt-out requests', '/api/opt-out-requests', marker)
      await expect(requestRows(page)).toHaveCount(3)
      const row = requestRow(page, approveId)
      for (const text of [a, b, 'AS64511', 'noc@example.org', 'Please stop scanning us.', request.clientBlock, 'pending']) await expect(row).toContainText(text)

      // The request dialog, also opened by a link: every field, the visitor's text as text.
      await openPage(page, `/admin/opt-outs?tab=requests&request=${approveId}`)
      const dialog = page.getByRole('dialog', { name: /^Opt-out request/ })
      const details = dialog.getByTestId('opt-out-request')
      for (const text of [
        a,
        b,
        'AS64511',
        marker,
        'noc@example.org',
        'Please stop scanning us.',
        request.clientIp,
        request.clientNet,
        request.clientBlock,
        FORM_USER_AGENT,
      ]) {
        await expect(details).toContainText(text)
      }
      await expect(dialog.getByRole('button', { name: 'Reject opt-out request' })).toBeVisible()
      await dialog.getByRole('button', { name: 'Approve opt-out request' }).click()

      // Approve: the AS number makes the selection broad; without it and with b DNS-only, only the chosen targets go.
      const approve = page.getByRole('dialog', { name: 'Approve opt-out request' })
      await expect(approve).toBeVisible()
      await expect(approve).toContainText('AS numbers cover every prefix their operator announces')
      await approve.getByRole('checkbox', { name: 'asn AS64511' }).click()
      await expect(approve).not.toContainText('AS numbers cover every prefix their operator announces')
      await approve.getByRole('switch', { name: `Block the addresses of ${b}` }).click()
      await approve.getByRole('textbox', { name: 'Note' }).fill('approved in the browser')
      const posted = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === `/api/opt-out-requests/${approveId}/approve`)
      await approve.getByRole('button', { name: 'Approve opt-out request' }).click()
      expect((await posted).postDataJSON()).toEqual({
        targets: [
          { value: a, blockAddresses: true },
          { value: b, blockAddresses: false },
        ],
        note: 'approved in the browser',
      })
      await expect(approve).toBeHidden()
      const approved = ok(await getOptOutRequest(adminApi, approveId), 'getOptOutRequest')
      optOuts.approved(approved)
      expect(approved).toMatchObject({ state: 'approved', note: 'approved in the browser' })
      const created = await Promise.all(approved.optOutIds.map(async (id) => ok(await getOptOut(adminApi, id), 'getOptOut')))
      expect(created.map((optOut) => [optOut.value, optOut.blockAddresses]).sort()).toEqual(
        [
          [a, true],
          [b, false],
        ].sort(),
      )

      // The approved request links its opt-outs: a link lands on the opt-out list searched for the value and closes the
      // dialog.
      await openPage(page, `/admin/opt-outs?tab=requests&request=${approveId}`)
      const decided = page.getByRole('dialog', { name: /^Opt-out request/ })
      await decided.getByRole('link', { name: `domain ${a}` }).click()
      await expect(page).toHaveURL((url) => url.searchParams.get('tab') === 'list' && !url.searchParams.has('request'))
      await expect(decided).toBeHidden()
      await expect(page.getByRole('textbox', { name: 'Search opt-outs' })).toHaveValue(a)

      // Reject with a note from the row menu.
      await openPage(page, '/admin/opt-outs')
      await search(page, 'Search opt-out requests', '/api/opt-out-requests', marker)
      await requestAction(page, rejectId, 'Reject opt-out request')
      const reject = page.getByRole('dialog', { name: 'Reject opt-out request' })
      await reject.getByRole('textbox', { name: 'Note' }).fill('not their network')
      await reject.getByRole('button', { name: 'Reject opt-out request' }).click()
      await expect(reject).toBeHidden()
      expect(ok(await getOptOutRequest(adminApi, rejectId), 'getOptOutRequest')).toMatchObject({ state: 'rejected', note: 'not their network' })

      // Delete after a confirmation; the opt-outs of an approval would stay.
      await requestAction(page, deleteId, 'Delete opt-out request')
      const confirm = page.getByRole('dialog')
      await expect(confirm).toContainText("Deletes the request and the submitter's data; opt-outs it created stay.")
      await confirm.getByRole('button', { name: /^Delete opt-out request/ }).click()
      await expect(requestRow(page, deleteId)).toHaveCount(0)
      expect((await getOptOutRequest(adminApi, deleteId)).status).toBe(404)

      // The state filter: pending by default, then the decided ones.
      await expect(requestRow(page, approveId)).toHaveCount(0)
      await choose(page, 'Filter by state', 'Approved')
      await expect(requestRow(page, approveId)).toBeVisible()
      await expect(requestRow(page, rejectId)).toHaveCount(0)
      await choose(page, 'Filter by state', 'Rejected')
      await expect(requestRow(page, rejectId)).toBeVisible()
      await choose(page, 'Filter by state', 'Any')
      await expect(requestRow(page, approveId)).toBeVisible()
      await expect(requestRow(page, rejectId)).toBeVisible()
    },
  )

  test(
    'the pending requests of one client block are deleted together after a confirmation',
    { tag: ['@UI-OPTOUT-001'] },
    async ({ page, adminApi, optOuts }) => {
      // Requests of a block of their own, written directly: the form keys a block on the suite's one client address.
      const block = `10.251.${randomInt(0, 256)}.0/24`
      const marker = unique('ui-block')
      const now = { $date: new Date().toISOString() }
      const documents = [1, 2].map((host) => ({
        _id: randomUUID(),
        state: 'pending',
        targets: [{ kind: 'domain', value: `${marker}-${host}.example` }],
        name: marker,
        email: null,
        message: null,
        clientIp: `${block.slice(0, -4)}${host}`,
        clientNet: `${block.slice(0, -4)}${host}/32`,
        clientBlock: block,
        userAgent: null,
        createdAt: now,
        updatedAt: now,
        decidedAt: null,
        decidedBy: null,
        note: null,
        optOutIds: [],
      }))
      for (const document of documents) optOuts.request(document._id)
      await insertDocuments('optOutRequests', documents)

      await openPage(page, '/admin/opt-outs?tab=requests')
      await search(page, 'Search opt-out requests', '/api/opt-out-requests', marker)
      await expect(requestRows(page)).toHaveCount(2)
      await requestAction(page, documents[0]!._id, `Delete pending requests from ${block}`)
      const confirm = page.getByRole('dialog')
      await expect(confirm).toContainText('2')
      const deleted = page.waitForRequest((r) => r.method() === 'DELETE' && new URL(r.url()).pathname === '/api/opt-out-requests')
      await confirm.getByRole('button', { name: /^Delete pending requests/ }).click()
      const query = new URL((await deleted).url()).searchParams
      expect([query.get('state'), query.get('clientBlock')]).toEqual(['pending', block])
      await expect(requestRows(page)).toHaveCount(0)
      expect(ok(await listOptOutRequests(adminApi, { clientBlock: block }), 'listOptOutRequests').items).toEqual([])
    },
  )

  test("a visitor's text is shown as text, never as markup", { tag: ['@UI-OPTOUT-005'] }, async ({ page, optOuts }) => {
    const marker = unique('ui-hostile')
    const name = `<img src="x" onerror="window.__optOutPwned = 1">${marker}`
    const message = `<script>window.__optOutPwned = 2</script><a href="javascript:alert(1)">click</a> \u001b[31mred\u001b[0m ${marker}`
    const id = await submitOptOutRequest(optOuts, [exampleDomain('uix')], { name, message, email: `${marker}@example.org` })

    await openPage(page, '/admin/opt-outs?tab=requests')
    await search(page, 'Search opt-out requests', '/api/opt-out-requests', marker)
    const row = requestRow(page, id)
    await expect(row).toContainText('<script>window.__optOutPwned = 2</script>')
    await openPage(page, `/admin/opt-outs?tab=requests&request=${id}`)
    const details = page.getByRole('dialog', { name: /^Opt-out request/ }).getByTestId('opt-out-request')
    await expect(details).toContainText(name)
    await expect(details).toContainText('<a href="javascript:alert(1)">click</a>')
    await expect(details.locator('img, script, a[href^="javascript:"]')).toHaveCount(0)
    expect(await page.evaluate(() => (window as unknown as { __optOutPwned?: number }).__optOutPwned)).toBeUndefined()
  })
})

test.describe('the opt-out list', () => {
  test(
    'targets are added line by line with the errors shown first; a domain is edited and removed in two steps',
    { tag: ['@UI-OPTOUT-002'] },
    async ({ page, adminApi, optOuts }) => {
      const [first, second] = [exampleDomain('uil1'), exampleDomain('uil2')]
      await openPage(page, '/admin/opt-outs?tab=list')
      await expect(page).toHaveTitle(TITLE)
      await page.getByRole('button', { name: 'Add opt-out', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Add opt-outs' })
      const lines = dialog.getByRole('textbox', { name: 'Targets', exact: true })

      // An invalid line is shown as it is typed, before anything is sent.
      const requests = recordApiRequests(page)
      await lines.fill(`${first}\n10.0.0.1`)
      await expect(dialog.getByRole('alert', { name: 'Invalid lines' })).toContainText(`Line 2: ${SPECIAL}`)
      expect(requests.filter((request) => request.method === 'POST' && request.url.pathname === '/api/opt-outs')).toHaveLength(0)

      // Two domains, DNS-only, with a note: one createOptOut each.
      await lines.fill(`${first}\n${second}`)
      await expect(dialog.getByRole('alert', { name: 'Invalid lines' })).toHaveCount(0)
      await dialog.getByRole('switch', { name: 'Block resolved addresses' }).click()
      await dialog.getByRole('textbox', { name: 'Note', exact: true }).fill('added in the browser')
      await dialog.getByRole('button', { name: 'Add 2 opt-outs', exact: true }).click()
      await expect(dialog).toBeHidden()
      const added = await Promise.all(
        [first, second].map(async (value) => {
          const [optOut] = ok(await listOptOuts(adminApi, { q: value }), 'listOptOuts').items
          expect(optOut, value).toBeDefined()
          optOuts.optOut(optOut!.id)
          expect(optOut).toMatchObject({ kind: 'domain', value, blockAddresses: false, note: 'added in the browser' })
          return optOut!
        }),
      )

      await choose(page, 'Filter by kind', 'Domain')
      await search(page, 'Search opt-outs', '/api/opt-outs', first)
      const row = optOutRow(page, added[0]!.id)
      await expect(row).toContainText(first)
      await expect(row).toContainText('DNS only')
      await expect(row).toContainText('added in the browser')
      await expect(optOutRow(page, added[1]!.id)).toHaveCount(0)

      // Edit: address blocking on, a new note.
      await row.getByRole('button', { name: `Opt-out actions for ${first}` }).click()
      await page.getByRole('menuitem', { name: 'Edit opt-out' }).click()
      const edit = page.getByRole('dialog', { name: `Edit opt-out ${first}` })
      await edit.getByRole('switch', { name: 'Block resolved addresses' }).click()
      await edit.getByRole('textbox', { name: 'Note', exact: true }).fill('checked in the browser')
      const patched = page.waitForRequest((r) => r.method() === 'PATCH' && new URL(r.url()).pathname === `/api/opt-outs/${added[0]!.id}`)
      await edit.getByRole('button', { name: 'Save opt-out', exact: true }).click()
      expect((await patched).postDataJSON()).toEqual({ blockAddresses: true, note: 'checked in the browser' })
      await expect(edit).toBeHidden()
      expect(ok(await getOptOut(adminApi, added[0]!.id), 'getOptOut')).toMatchObject({ blockAddresses: true, note: 'checked in the browser' })

      // Remove: the first click arms the button, the second removes the opt-out.
      await row.getByRole('button', { name: `Remove opt-out ${first}`, exact: true }).click()
      await row.getByRole('button', { name: `Confirm removing opt-out ${first}`, exact: true }).click()
      await expect(row).toHaveCount(0)
      expect((await getOptOut(adminApi, added[0]!.id)).status).toBe(404)
    },
  )
})

test.describe('export and import', () => {
  test(
    '"Export opt-outs" offers the JSON export file and the text list as download links',
    { tag: ['@UI-OPTOUT-006'] },
    async ({ page, adminApi, optOuts }) => {
      const domain = exampleDomain('uiexp')
      await mustCreateOptOut(adminApi, optOuts, { target: domain, blockAddresses: false, note: 'exported in the browser' })
      const requests = recordApiRequests(page)
      await openPage(page, '/admin/opt-outs?tab=list')
      await page.getByRole('button', { name: 'Export opt-outs', exact: true }).click()
      const json = page.getByRole('menuitem', { name: 'JSON export file' })
      const text = page.getByRole('menuitem', { name: 'Text, one value per line' })
      await expect(json).toHaveAttribute('href', '/api/opt-outs/export?format=json')
      await expect(json).toHaveAttribute('download', /.*/)
      await expect(text).toHaveAttribute('href', '/api/opt-outs/export?format=text')
      await expect(text).toHaveAttribute('download', /.*/)
      await page.keyboard.press('Escape')
      // Downloads are navigations of the links, never reads of the page.
      expect(requests.filter((request) => request.url.pathname === '/api/opt-outs/export')).toEqual([])

      // What the links download with the admin's session: the list as attachments.
      const file = await page.request.get(new URL('/api/opt-outs/export?format=json', page.url()).toString())
      expect(file.status()).toBe(200)
      expect(file.headers()['content-disposition']).toMatch(/^attachment; filename="scantor-opt-outs-\d{8}\.json"/)
      expect(((await file.json()) as OptOutExportFile).optOuts).toContainEqual(
        expect.objectContaining({ kind: 'domain', value: domain, blockAddresses: false, note: 'exported in the browser' }),
      )
      const list = await page.request.get(new URL('/api/opt-outs/export?format=text', page.url()).toString())
      expect(list.status()).toBe(200)
      expect(list.headers()['content-disposition']).toMatch(/^attachment; filename="scantor-opt-outs-\d{8}\.txt"/)
      expect((await list.text()).split('\n')).toContain(domain)
    },
  )

  test(
    '"Import opt-outs" shows the pasted targets and refused lines first, waits for the confirmation of a broad selection and imports',
    { tag: ['@UI-OPTOUT-007', '@OPTOUT-010'] },
    async ({ page, adminApi, optOuts }) => {
      const [first, second] = [exampleDomain('uiimp1'), exampleDomain('uiimp2')]
      const existing = await mustCreateOptOut(adminApi, optOuts, { target: second, blockAddresses: false })
      await openPage(page, '/admin/opt-outs')
      await expect(page).toHaveTitle(TITLE)
      const requests = recordApiRequests(page)
      await page.getByRole('button', { name: 'Import opt-outs', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Import opt-outs' })
      const field = dialog.getByRole('textbox', { name: 'Targets to import' })
      const preview = dialog.getByRole('status', { name: 'Import preview' })
      const submit = dialog.getByRole('button', { name: 'Import opt-outs', exact: true })

      // A refused line shows as it is typed, before anything is sent; comments are skipped.
      await field.fill(`# from the operator\n${first}\n10.0.0.1`)
      await expect(dialog.getByRole('alert', { name: 'Invalid entries' })).toContainText(`Line 3: ${SPECIAL}`)
      await expect(submit).toBeDisabled()

      // An AS number is a broad selection: the dialog warns, the server asks, and the next send needs the confirmation.
      await field.fill(`# from the operator\n${first}\nAS64511\n${second}\n${first.toUpperCase()}`)
      await expect(dialog.getByRole('alert', { name: 'Invalid entries' })).toHaveCount(0)
      await expect(preview).toHaveText('3 targets: 2 domains, 1 AS number')
      await expect(dialog).toContainText('AS numbers cover every prefix their operator announces')
      await submit.click()
      const confirmBroad = dialog.getByRole('checkbox', { name: 'Confirm the broad selection' })
      await expect(confirmBroad).toBeVisible()
      await expect(submit).toBeDisabled()

      // Without the AS number nothing is broad: two domains, DNS-only, with a note.
      await field.fill(`# from the operator\n${first}\n${second}\n${first.toUpperCase()}`)
      await expect(confirmBroad).toHaveCount(0)
      await expect(preview).toHaveText('2 targets: 2 domains')
      await dialog.getByRole('switch', { name: 'Block resolved addresses' }).click()
      await dialog.getByRole('textbox', { name: 'Note', exact: true }).fill('imported in the browser')
      const posted = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/opt-outs/import')
      await submit.click()
      expect((await posted).postDataJSON()).toEqual({
        optOuts: [
          { value: first, blockAddresses: false, note: 'imported in the browser' },
          { value: second, blockAddresses: false, note: 'imported in the browser' },
        ],
      })
      await expect(dialog).toBeHidden()
      await expectToastAnywhere(page, '1 created, 1 updated, 0 unchanged')
      const [created] = ok(await listOptOuts(adminApi, { q: first }), 'listOptOuts').items
      expect(created, first).toBeDefined()
      optOuts.optOut(created!.id)
      expect(created).toMatchObject({ kind: 'domain', value: first, blockAddresses: false, note: 'imported in the browser' })
      // The existing opt-out got the note it lacked; the 422 wrote nothing and sent no confirmation.
      expect(ok(await getOptOut(adminApi, existing.id), 'getOptOut')).toMatchObject({ blockAddresses: false, note: 'imported in the browser' })
      const imports = requests.filter((request) => request.method === 'POST' && request.url.pathname === '/api/opt-outs/import')
      expect(imports).toHaveLength(2)

      // The opt-out list shows afterwards.
      await expect(page).toHaveURL((url) => url.searchParams.get('tab') === 'list')
      await search(page, 'Search opt-outs', '/api/opt-outs', first)
      const row = optOutRow(page, created!.id)
      await expect(row).toContainText('DNS only')
      await expect(row).toContainText('imported in the browser')
    },
  )

  test(
    "a chosen file is imported with the settings of its entries; the server's refusals show under their lines",
    { tag: ['@UI-OPTOUT-008', '@OPTOUT-011'] },
    async ({ page, adminApi, optOuts }) => {
      const [first, second] = [exampleDomain('uifile1'), exampleDomain('uifile2')]
      const at = new Date().toISOString()
      const exported = {
        format: 'scantor-opt-outs',
        version: 1,
        exportedAt: at,
        count: 2,
        optOuts: [
          { kind: 'domain', value: first, blockAddresses: false, note: 'from an export file', createdAt: at, updatedAt: at },
          { kind: 'domain', value: second, blockAddresses: false, note: null, createdAt: at, updatedAt: at },
        ],
      }
      await openPage(page, '/admin/opt-outs?tab=list')
      await page.getByRole('button', { name: 'Import opt-outs', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Import opt-outs' })
      const input = dialog.locator('input[type="file"]')
      const preview = dialog.getByRole('status', { name: 'Import preview' })
      const submit = dialog.getByRole('button', { name: 'Import opt-outs', exact: true })

      // Only .json and .txt files.
      await input.setInputFiles({ name: 'opt-outs.csv', mimeType: 'text/csv', buffer: Buffer.from(`${first}\n`) })
      await expect(dialog.getByText('Expected a .json or .txt file')).toBeVisible()
      await expect(submit).toBeDisabled()

      // Ranges beyond the address caps of the list: the server names the line that crosses them, and nothing is imported.
      const ranges = [first, '11.0.0.0/8', '12.0.0.0/8', '13.0.0.0/8', '14.0.0.0/8', '15.0.0.0/8'].join('\n')
      await input.setInputFiles({ name: 'ranges.txt', mimeType: 'text/plain', buffer: Buffer.from(`${ranges}\n`) })
      await expect(dialog.getByTestId('file-drop-zone')).toContainText('ranges.txt')
      await expect(dialog.getByRole('textbox', { name: 'Targets to import' })).toBeDisabled()
      await expect(preview).toHaveText('6 targets: 5 CIDR ranges, 1 domain')
      await expect(dialog).toContainText('This covers 83,886,080 IPv4 addresses')
      await submit.click()
      await expect(alertBox(dialog, 'Nothing was imported')).toContainText(/Line [56]: the opt-out list would cover \d+ IPv4 addresses/)
      expect(ok(await listOptOuts(adminApi, { q: first }), 'listOptOuts').items).toEqual([])

      // An export file: its entries keep their address blocking and notes (the dialog's switch and note are for lines).
      await dialog.getByRole('button', { name: 'Remove file' }).click()
      await input.setInputFiles({ name: 'opt-outs.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exported, null, 2)) })
      await expect(preview).toHaveText('2 targets: 2 domains')
      await expect(alertBox(dialog, 'Nothing was imported')).toHaveCount(0)
      await expect(dialog.getByRole('switch', { name: 'Block resolved addresses' })).toHaveCount(0)
      const posted = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/opt-outs/import')
      await submit.click()
      expect((await posted).postDataJSON()).toEqual({
        optOuts: [
          { value: first, kind: 'domain', blockAddresses: false, note: 'from an export file' },
          { value: second, kind: 'domain', blockAddresses: false, note: null },
        ],
      })
      await expect(dialog).toBeHidden()
      await expectToastAnywhere(page, '2 created, 0 updated, 0 unchanged')
      for (const [value, note] of [
        [first, 'from an export file'],
        [second, null],
      ] as const) {
        const [optOut] = ok(await listOptOuts(adminApi, { q: value }), 'listOptOuts').items
        expect(optOut, value).toBeDefined()
        optOuts.optOut(optOut!.id)
        expect(optOut).toMatchObject({ kind: 'domain', value, blockAddresses: false, note })
      }
    },
  )
})

test.describe('enforcement', () => {
  test(
    'the enforcement tab shows the blocklist and every node, refreshes the list and checks a target',
    { tag: ['@UI-OPTOUT-003'] },
    async ({ page, adminApi, optOuts }) => {
      const domain = exampleDomain('uienf')
      await mustCreateOptOut(adminApi, optOuts, { target: domain, blockAddresses: false })
      await openPage(page, '/admin/opt-outs?tab=enforcement')
      const panel = page.getByTestId('opt-out-enforcement')
      await expect(panel).toContainText('strict')
      await expect(panel.getByRole('button', { name: 'Refresh domains and AS numbers' })).toBeVisible()
      // Every node with its enforcement, whatever the mode; nothing is required while no address is opted out.
      const nodes = panel.getByLabel('Opt-out enforcement by node', { exact: true })
      const shared = ok(await adminApi.listNodes(), 'listNodes').items.filter((node) => ['builtin', 'remote-1'].includes(node.name))
      expect(shared).toHaveLength(2)
      for (const node of shared) {
        const row = nodes.locator(`tr[data-row-id="${node.id}"]`)
        await expect(row).toContainText(node.name)
        await expect(row).toContainText('enforcing')
        await expect(row).not.toContainText('not enforcing')
      }

      const refreshed = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/opt-outs/refresh')
      await panel.getByRole('button', { name: 'Refresh domains and AS numbers' }).click()
      await refreshed

      const target = panel.getByRole('textbox', { name: 'Target to check' })
      const check = panel.getByRole('button', { name: 'Check target', exact: true })
      const result = panel.getByRole('status')
      await target.fill(`www.${domain}`)
      await check.click()
      await expect(result).toContainText(`domain www.${domain}`)
      await expect(result).toContainText('covered')
      await expect(result).not.toContainText('not covered')
      await expect(result.getByLabel('Matching opt-outs')).toContainText(`domain ${domain}`)
      const none = exampleDomain('uinone')
      await target.fill(none)
      await check.click()
      await expect(result).toContainText(`domain ${none}`)
      await expect(result).toContainText('not covered')
      // A refused target shows the parser's reason.
      await target.fill('10.0.0.1')
      await check.click()
      await expect(panel.getByRole('alert')).toContainText(SPECIAL)
    },
  )
})

test.describe('sidebar', () => {
  test('the Opt-outs badge shows the pending count of the blocklist status, 200+ above 200, hidden at 0', { tag: ['@UI-OPTOUT-004'] }, async ({ page }) => {
    // The badge polls getOptOutBlocklist's pendingRequests (a count), never the requests themselves.
    let pending = 0
    const requests = recordApiRequests(page)
    await page.route(
      (url) => url.pathname === '/api/opt-outs/blocklist',
      (route) => patchJsonResponse<OptOutBlocklist>(route, (body) => ({ ...body, pendingRequests: pending })),
    )
    await page.clock.install()
    // A page that reads no opt-out requests itself.
    await openPage(page, '/admin/nodes?view=table')
    const link = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: /^Opt-outs\b/ })
    await expect(link).toHaveText(/^Opt-outs$/)
    for (const [count, label] of [
      [4, '4'],
      [200, '200'],
      [1000, '200+'],
    ] as const) {
      pending = count
      await page.clock.runFor(SIDEBAR_POLL_MS)
      await expect(link).toHaveText(new RegExp(`^Opt-outs\\s*${escape(label)}$`))
    }
    pending = 0
    await page.clock.runFor(SIDEBAR_POLL_MS)
    await expect(link).toHaveText(/^Opt-outs$/)
    expect(requests.filter((request) => request.url.pathname.startsWith('/api/opt-out-requests'))).toEqual([])
  })

  test('a pending request shows in the badge', { tag: ['@UI-OPTOUT-004'] }, async ({ page, optOuts }) => {
    await submitOptOutRequest(optOuts, [exampleDomain('uibadge')])
    await openPage(page, '/admin/opt-outs')
    const link = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: /^Opt-outs\b/ })
    await expect(link).toHaveText(/^Opt-outs\s*\d+\+?$/)
  })
})
