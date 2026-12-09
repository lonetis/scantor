import type { Page } from '@playwright/test'
import { ok } from '../helpers/api-client'
import { disclaimerUrl, exampleDomain, getDisclaimer, getOptOutRequest, optOutCleanupFixture, type OptOutCleanup } from '../helpers/opt-outs'
import { gotoWithRetry } from '../helpers/ui'
import { expect, test as base } from '../fixtures'

// The disclaimer page in a real browser (docs/security.md DSC-n, docs/guide/responsible-scanning.md): Chromium loads the
// shared page through Traefik and submits its opt-out form as a visitor does. The browser sends its own Origin,
// Sec-Fetch-Site and Referer under the page's referrer policy (same-origin), and the listener's request-origin checks
// must let exactly that through. The page's requests go through Chromium, never the Node-side routing of the dashboard
// specs: the headers the browser adds are what this test is about.

const test = base.extend<{ optOuts: OptOutCleanup }>({ optOuts: optOutCleanupFixture })

// A visitor of the disclaimer page has no dashboard session.
test.use({ storageState: { cookies: [], origins: [] } })

const TARGETS_LABEL = 'Addresses, networks, domains or AS numbers (one per line, at most 32)'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Submits the page's form and returns the answer to its POST. */
async function submit(page: Page) {
  const answer = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/opt-out')
  await page.getByRole('button', { name: 'Request opt-out', exact: true }).click()
  return answer
}

test(
  'a browser loads the page through Traefik and submits its form: errors keep the values, a valid request gets a reference',
  { tag: ['@DISC-004'] },
  async ({ page, adminApi, optOuts }) => {
    // The shared page is published with the form (global setup); other specs may change its text meanwhile.
    expect(ok(await getDisclaimer(adminApi), 'getDisclaimer')).toMatchObject({ published: true, formActive: true })
    const loaded = await gotoWithRetry(page, `${disclaimerUrl()}/`)
    expect(loaded?.status()).toBe(200)
    expect(loaded?.headers()['referrer-policy']).toBe('same-origin')
    await expect(page.locator('form#opt-out')).toBeVisible()
    // The honeypot is out of sight and out of the accessibility tree.
    await expect(page.locator('.scantor-opt-out-trap')).toHaveAttribute('aria-hidden', 'true')

    // An invalid line: the page comes back with the error and every value as typed.
    const domain = exampleDomain('browser')
    await page.getByLabel(TARGETS_LABEL).fill(`${domain}\n10.0.0.1`)
    await page.getByLabel('Name (optional)').fill('Browser <Tester>')
    await page.getByLabel('Email for questions (optional)').fill('noc@example.org')
    await page.getByLabel('Message (optional)').fill('Sent from a real browser.')
    const refused = await submit(page)
    expect(refused.status()).toBe(400)
    // The browser's own request headers: the page's origin, same-origin, and a Referer within the origin.
    const sent = await refused.request().allHeaders()
    expect(sent.origin).toBe(disclaimerUrl())
    expect(sent['sec-fetch-site']).toBe('same-origin')
    expect(sent.referer ?? `${disclaimerUrl()}/`).toMatch(new RegExp(`^${disclaimerUrl().replace(/[.]/g, '\\.')}/`))
    const alert = page.getByRole('alert')
    await expect(alert).toContainText('Your request was not submitted:')
    await expect(alert).toContainText('Line 2 (10.0.0.1): private, local and other special-purpose addresses cannot be opted out.')
    await expect(page.getByLabel(TARGETS_LABEL)).toHaveValue(`${domain}\n10.0.0.1`)
    await expect(page.getByLabel('Name (optional)')).toHaveValue('Browser <Tester>')
    await expect(page.getByLabel('Email for questions (optional)')).toHaveValue('noc@example.org')

    // Corrected, the same form is accepted: 200 and a reference, in place of the form.
    await page.getByLabel(TARGETS_LABEL).fill(domain)
    const accepted = await submit(page)
    expect(accepted.status()).toBe(200)
    const status = page.getByRole('status')
    await expect(status).toContainText('Thank you. Your opt-out request was received.')
    const reference = (await status.locator('code').textContent())?.trim() ?? ''
    expect(reference).toMatch(UUID)
    optOuts.request(reference)
    await expect(page.getByRole('button', { name: 'Request opt-out' })).toHaveCount(0)

    const request = ok(await getOptOutRequest(adminApi, reference), 'getOptOutRequest')
    expect(request).toMatchObject({ state: 'pending', name: 'Browser <Tester>', email: 'noc@example.org', message: 'Sent from a real browser.' })
    expect(request.targets.map((target) => target.value)).toEqual([domain])
    expect(request.userAgent).toMatch(/Chrome/)
  },
)
