import type { Page, Route } from '@playwright/test'
import type { Disclaimer } from '#shared/types/disclaimer'
import { DISCLAIMER_EXAMPLE_MARKDOWN } from '#shared/utils/disclaimer'
import { ok } from '../helpers/api-client'
import { env } from '../helpers/env'
import { disclaimerUrl, getDisclaimer, updateDisclaimer } from '../helpers/opt-outs'
import { withDisclaimer } from '../helpers/singletons'
import { expectToast, openTab } from '../helpers/ui'
import { alertBox, fulfillJson, nodeRoutedContext, openPage, workerTenant } from '../helpers/ui-shell-tasks'
import { expect, test as base, unique } from '../fixtures'

// The worker's tenant under a session file of its own, and the dashboard's requests sent from Node (helpers/ui-shell-tasks.ts).
const test = base.extend({ user: [workerTenant, { scope: 'worker' }], context: nodeRoutedContext })

// The disclaimer page in the dashboard (docs/ui.md §5.26): the state of the public page, the editor of its format, title
// and content with the placeholders and the example, saving with the loaded revision and the conflict alert, and the
// preview in a sandboxed iframe. The page is one per master: a test that saves it holds withDisclaimer and puts the
// shared page back (helpers/singletons.ts); states the shared stack cannot show (no URL, disabled, no form) are
// answered by route mocks.

// The seeded admin's saved session; overriding the storage state also spares the worker's tenant (and its sign-in).
test.use({ role: 'admin', storageState: env.paths.adminState })

const TITLE = 'Disclaimer page · scantor'

/** Answers getDisclaimer with `state` (every other request reaches the server). */
async function mockDisclaimer(page: Page, state: () => Disclaimer): Promise<void> {
  await page.route(
    (url) => url.pathname === '/api/disclaimer',
    (route: Route) => (route.request().method() === 'GET' ? fulfillJson(route, state()) : route.fallback()),
  )
}

function stateCard(page: Page) {
  return page.getByTestId('disclaimer-state')
}

test.describe('disclaimer page editor', () => {
  test(
    'the editor holds the saved page; a save sends the changed fields with the loaded revision; a save over another admin’s change asks to reload',
    { tag: ['@UI-DISC-001'] },
    async ({ page, adminApi }) => {
      await withDisclaimer(async () => {
        const before = ok(await getDisclaimer(adminApi), 'getDisclaimer')
        try {
          await openPage(page, '/admin/disclaimer')
          await expect(page).toHaveTitle(TITLE)
          const titleInput = page.getByRole('textbox', { name: 'Title', exact: true })
          const content = page.getByRole('textbox', { name: 'Content', exact: true })
          const save = page.getByRole('button', { name: 'Save disclaimer page', exact: true })
          await expect(titleInput).toHaveValue(before.title)
          await expect(content).toHaveValue(before.content)
          await expect(page.getByRole('switch', { name: 'Enable the disclaimer page' })).toBeChecked()
          await expect(page.getByRole('combobox', { name: 'Format' })).toContainText('Markdown')
          await expect(save).toBeDisabled()
          await expect(page.getByText(/ of 128 KiB$/)).toBeVisible()
          for (const placeholder of ['{{optOutForm}}', '{{disclaimerUrl}}', '{{visitorIp}}']) {
            await expect(page.getByRole('button', { name: `Copy ${placeholder}`, exact: true })).toBeVisible()
          }
          const open = page.getByRole('link', { name: 'Open disclaimer page' })
          await expect(open).toHaveAttribute('href', `${disclaimerUrl()}/`)
          await expect(open).toHaveAttribute('target', '_blank')
          await expect(open).toHaveAttribute('rel', /noopener/)

          // A changed title: only it is sent, with the revision the form was loaded from.
          const title = `Scans of ${unique('ui')}`
          await titleInput.fill(title)
          await expect(save).toBeEnabled()
          const patch = page.waitForRequest((request) => request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/disclaimer')
          await save.click()
          expect((await patch).postDataJSON()).toEqual({ title, revision: before.revision })
          await expectToast(page, 'Disclaimer page saved')
          await expect(save).toBeDisabled()
          const saved = ok(await getDisclaimer(adminApi), 'getDisclaimer')
          expect(saved).toMatchObject({ title, revision: before.revision + 1, published: true, formActive: true })
          await expect(stateCard(page)).toContainText(`revision ${saved.revision}`)

          // Another admin saves while this one edits: the save is refused and "Reload" shows their version.
          await content.fill(`${before.content}\nAn edit in the browser.\n`)
          ok(await updateDisclaimer(adminApi, { title: `${title} (by another admin)` }), 'updateDisclaimer')
          await save.click()
          const conflict = alertBox(page, 'Changed by another admin')
          await expect(conflict).toBeVisible()
          await expect(save).toBeDisabled()
          await conflict.getByRole('button', { name: 'Reload' }).click()
          await expect(conflict).toBeHidden()
          await expect(titleInput).toHaveValue(`${title} (by another admin)`)
          await expect(content).toHaveValue(before.content)

          // "Insert example" fills only an empty content.
          const insert = page.getByRole('button', { name: 'Insert example', exact: true })
          await expect(insert).toBeDisabled()
          await content.fill('')
          await expect(insert).toBeEnabled()
          await insert.click()
          await expect(content).toHaveValue(DISCLAIMER_EXAMPLE_MARKDOWN)
          await expect(insert).toBeDisabled()
          await expect(save).toBeEnabled()
        } finally {
          ok(
            await updateDisclaimer(adminApi, { enabled: before.enabled, format: before.format, title: before.title, content: before.content }),
            'restore the disclaimer page',
          )
        }
      })
    },
  )

  test(
    'the preview renders the unsaved content in an iframe without scripts, forms or access to the dashboard',
    { tag: ['@UI-DISC-002'] },
    async ({ page, adminApi }) => {
      const saved = ok(await getDisclaimer(adminApi), 'getDisclaimer')
      await openPage(page, '/admin/disclaimer')
      const content = page.getByRole('textbox', { name: 'Content', exact: true })
      await expect(content).not.toHaveValue('')
      const marker = unique('preview')
      await content.fill(`# ${marker}\n\nYour address: {{visitorIp}}\n\n{{optOutForm}}\n\n<script>parent.document.title = 'changed by the preview'</script>\n`)

      const rendered = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/disclaimer/preview')
      await openTab(page, 'Preview')
      await expect(page).toHaveURL((url) => url.searchParams.get('tab') === 'preview')
      expect((await rendered).postDataJSON()).toMatchObject({ format: saved.format, content: expect.stringContaining(marker) })
      const frame = page.getByTestId('disclaimer-preview')
      await expect(frame).toHaveAttribute('sandbox', '')
      await expect(frame).toHaveAttribute('title', 'Disclaimer preview')
      await expect(frame).toHaveAttribute('srcdoc', new RegExp(marker))
      await expect(frame).toHaveAttribute('srcdoc', /<form class="scantor-opt-out"/)
      // The sandbox runs no script: the dashboard keeps its title.
      await expect(page).toHaveTitle(TITLE)

      // An edit is rendered again; the saved page never changes.
      await openTab(page, 'Edit')
      const second = unique('preview')
      await content.fill(`# ${second}\n`)
      await openTab(page, 'Preview')
      await expect(frame).toHaveAttribute('srcdoc', new RegExp(second))
      await expect(frame).not.toHaveAttribute('srcdoc', /<form class="scantor-opt-out"/)
      expect(ok(await getDisclaimer(adminApi), 'getDisclaimer').content).not.toContain(marker)
    },
  )
})

test.describe('disclaimer page state', () => {
  test('the state card says whether the page is served and why its form takes no requests', { tag: ['@UI-DISC-003'] }, async ({ page, adminApi }) => {
    const real = ok(await getDisclaimer(adminApi), 'getDisclaimer')
    let state: Disclaimer = { ...real, url: null, published: false, formActive: false }
    await mockDisclaimer(page, () => state)
    await openPage(page, '/admin/disclaimer')
    const card = stateCard(page)

    // No SCANTOR_DISCLAIMER_URL: nothing is served, and there is no page to open.
    await expect(alertBox(page, 'SCANTOR_DISCLAIMER_URL is not set: the page is not served')).toBeVisible()
    await expect(card).toContainText('not published')
    await expect(card).toContainText('SCANTOR_DISCLAIMER_URL is empty')
    await expect(card).toContainText('Opt-out form inactive: the page is not published')
    await expect(page.getByRole('link', { name: 'Open disclaimer page' })).toHaveCount(0)

    // Disabled and empty.
    state = { ...real, enabled: false, content: '', published: false, formActive: false }
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(card).toContainText('disabled, the content is empty')
    await expect(card).toContainText(real.url!)

    // Published without the placeholder.
    state = { ...real, content: '# No form here', published: true, formActive: false }
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(card).toContainText('Opt-out form inactive: the content has no {{optOutForm}}')
    await expect(card).not.toContainText('not published')

    // The shared page: published with an active form, and who saved it last.
    state = real
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(card).toContainText('published')
    await expect(card).not.toContainText('not published')
    await expect(card).toContainText('Opt-out form active')
    await expect(card).toContainText(real.url!)
    await expect(card).toContainText(`revision ${real.revision}`)
    if (real.updatedBy) await expect(card.getByRole('button', { name: `Copy id of admin ${real.updatedBy}` })).toBeVisible()
  })
})
