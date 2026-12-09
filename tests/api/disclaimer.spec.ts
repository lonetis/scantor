import type { Disclaimer } from '#shared/types/disclaimer'
import { DISCLAIMER_EXAMPLE_MARKDOWN } from '#shared/utils/disclaimer'
import { ok } from '../helpers/api-client'
import { stackValue } from '../helpers/api-auth'
import { connectMcpWithKey } from '../helpers/mcp'
import { createTemporaryKey } from '../helpers/mcp-accounts'
import { callOk, callToolError, unwrap } from '../helpers/mcp-tools'
import { disclaimerUrl, errorOf, getDisclaimer, issuesOf, previewDisclaimer, updateDisclaimer } from '../helpers/opt-outs'
import { withDisclaimer } from '../helpers/singletons'
import { expect, test, unique } from '../fixtures'

// The disclaimer page settings (docs/api.md tag disclaimer, docs/guide/responsible-scanning.md): getDisclaimer,
// updateDisclaimer (a merge with optimistic concurrency), previewDisclaimer (the public renderer in preview mode) and
// InstanceInfo.disclaimer. The page is one document of the master: global setup publishes it with the opt-out form, and
// a test that saves it holds withDisclaimer and leaves it published with the form (docs/testing.md §9). The defaults of
// a new deployment, unpublished states and the first save run on throwaway orchestrators (security/disclaimer.spec.ts).

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const FORM_OPEN = '<form class="scantor-opt-out" id="opt-out" method="post" action="/opt-out#opt-out" accept-charset="utf-8">'
const FORM_PLACEHOLDER = /\{\{\s*optOutForm\s*\}\}/

/** The settings a test found, so it can put them back as they were (published, with the form). */
function restorable(page: Disclaimer) {
  return { enabled: page.enabled, format: page.format, title: page.title, content: page.content }
}

test.describe('disclaimer settings', () => {
  test('updates merge into the published page, count revisions, record the admin and refuse a stale revision', { tag: ['@DISC-001'] }, async ({ adminApi }) => {
    const adminId = ok(await adminApi.getAccount(), 'getAccount').id
    await withDisclaimer(async () => {
      const before = ok(await getDisclaimer(adminApi), 'getDisclaimer')
      expect(before).toMatchObject({ url: disclaimerUrl(), enabled: true, published: true, formActive: true })
      expect(before.content).toMatch(FORM_PLACEHOLDER)
      expect(before.revision).toBeGreaterThan(0)
      try {
        // A merge: the title changes, everything else stays; the revision counts the save.
        const title = `Research scans ${unique('title')}`
        const saved = ok(await updateDisclaimer(adminApi, { title, revision: before.revision }), 'updateDisclaimer')
        expect(saved).toEqual({ ...before, title, revision: before.revision + 1, updatedAt: expect.stringMatching(ISO), updatedBy: adminId })
        // getDisclaimer reads fresh, so a read-modify-write sees the new revision at once.
        expect(ok(await getDisclaimer(adminApi), 'getDisclaimer')).toEqual(saved)

        // A save based on an older revision is refused with the current one.
        const stale = errorOf(await updateDisclaimer(adminApi, { title: 'lost update', revision: before.revision }), 409, 'invalidState')
        expect(stale.details).toMatchObject({ revision: saved.revision })
        expect(ok(await getDisclaimer(adminApi), 'getDisclaimer').title).toBe(title)

        // Without a revision the save applies; more content keeps the form active.
        const content = `${before.content}\n\nAn appended paragraph ${unique('p')}.\n`
        const appended = ok(await updateDisclaimer(adminApi, { content }), 'updateDisclaimer')
        expect(appended).toMatchObject({ content, title, revision: saved.revision + 1, published: true, formActive: true })

        // Invalid bodies change nothing: one issue at the field (dot paths, `path: message`).
        const nothing = ': at least one of enabled, format, title or content is required'
        const invalid: [unknown, string][] = [
          [{}, nothing],
          [{ revision: appended.revision }, nothing],
          [{ format: 'pdf' }, 'format: '],
          [{ title: 't'.repeat(201) }, 'title: '],
          [{ content: 'x'.repeat(131_073) }, 'content: must be at most 128 KiB'],
          // bytes count, not characters: 65 537 two-byte characters
          [{ content: 'ü'.repeat(65_537) }, 'content: must be at most 128 KiB'],
          [{ revision: -1, title }, 'revision: '],
          [{ enabled: 'yes' }, 'enabled: '],
          // the URL is configuration (SCANTOR_DISCLAIMER_URL), never a setting
          [{ url: 'https://elsewhere.example', title }, 'url: unknown field'],
        ]
        for (const [body, issue] of invalid) {
          const issues = issuesOf(await updateDisclaimer(adminApi, body))
          expect(
            issues.some((line) => line.startsWith(issue)),
            `${JSON.stringify(body).slice(0, 80)}: ${issues.join('; ')}`,
          ).toBe(true)
        }
        expect(ok(await getDisclaimer(adminApi), 'getDisclaimer').revision).toBe(appended.revision)
      } finally {
        ok(await updateDisclaimer(adminApi, restorable(before)), 'restore the disclaimer page')
      }
      const restored = ok(await getDisclaimer(adminApi), 'getDisclaimer')
      expect(restored).toMatchObject({ ...restorable(before), published: true, formActive: true })
    })
  })

  test('only admins read and write the disclaimer page', { tag: ['@DISC-001'] }, async ({ api, apiKeyApi, anonApi }) => {
    for (const [who, client] of [
      ['session', api],
      ['API key', apiKeyApi],
    ] as const) {
      errorOf(await getDisclaimer(client), 403, 'adminRequired')
      errorOf(await updateDisclaimer(client, { title: who }), 403, 'adminRequired')
      errorOf(await previewDisclaimer(client, { format: 'markdown', title: who, content: who }), 403, 'adminRequired')
    }
    errorOf(await getDisclaimer(anonApi), 401, 'unauthorized')
    errorOf(await updateDisclaimer(anonApi, { title: 'anonymous' }), 401, 'unauthorized')
  })

  test(
    'get_disclaimer and update_disclaimer are admin tools that wrap the title and content as untrusted data',
    { tag: ['@DISC-001', '@MCP-023'] },
    async ({ adminApi, mcpKey }) => {
      const key = await createTemporaryKey(adminApi, unique('mcp-disclaimer'))
      const client = await connectMcpWithKey(key.key)
      try {
        const tools = (await client.listTools()).tools
        expect(tools.find((tool) => tool.name === 'get_disclaimer')?.annotations).toMatchObject({ readOnlyHint: true })
        expect(tools.find((tool) => tool.name === 'update_disclaimer')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true })
        // A user's key has neither tool.
        const userTools = (await mcpKey.listTools()).tools.map((tool) => tool.name)
        expect(userTools).not.toContain('get_disclaimer')
        expect(userTools).not.toContain('update_disclaimer')

        await withDisclaimer(async () => {
          const before = ok(await getDisclaimer(adminApi), 'getDisclaimer')
          const read = await callOk<Record<string, unknown>>(client, 'get_disclaimer', {})
          expect(unwrap<string>(read.title, 'title')).toBe(before.title)
          expect(unwrap<string>(read.content, 'content')).toBe(before.content)
          expect(read).toMatchObject({ url: before.url, enabled: true, published: true, formActive: true, revision: before.revision })

          // An agent's read-modify-write: the current values again, based on the revision it read.
          const written = await callOk<Record<string, unknown>>(client, 'update_disclaimer', { ...restorable(before), revision: before.revision })
          expect(written).toMatchObject({ revision: before.revision + 1, published: true, formActive: true })
          expect(unwrap<string>(written.content, 'content')).toBe(before.content)
          const conflict = await callToolError(client, 'update_disclaimer', { title: before.title, revision: before.revision })
          expect(conflict).toMatchObject({ httpStatus: 409, code: 'invalidState', details: { revision: before.revision + 1 } })
          expect(ok(await getDisclaimer(adminApi), 'getDisclaimer')).toMatchObject({ ...restorable(before), revision: before.revision + 1 })
        })
      } finally {
        await client.close()
        await key.dispose()
      }
    },
  )
})

test.describe('disclaimer preview', () => {
  test('the preview renders Markdown in the layout with the placeholders and the form, like the live page', { tag: ['@DISC-002'] }, async ({ adminApi }) => {
    const content = [
      '# Who scans you',
      '',
      'You connect from `{{visitorIp}}` and read {{ disclaimerUrl }}.',
      '',
      '{{optOutForm}}',
      '',
      'An unknown {{placeholder}} stays, <b>raw HTML</b> stays too.',
      '',
      'A second {{optOutForm}} renders nothing.',
    ].join('\n')
    const { html } = ok(await previewDisclaimer(adminApi, { format: 'markdown', title: 'Scans <by us>', content }), 'previewDisclaimer')
    expect(html.startsWith('<!doctype html>\n<html lang="en">')).toBe(true)
    expect(html).toContain('<meta name="referrer" content="same-origin">')
    expect(html).toContain('<title>Scans &lt;by us&gt;</title>')
    expect(html).toContain('<main class="scantor-disclaimer">')
    expect(html).toMatch(/<h1[^>]*>Who scans you<\/h1>/)
    // {{visitorIp}} is the caller's client IP, {{disclaimerUrl}} the configured URL.
    expect(html).toMatch(/You connect from <code>[0-9a-f.:]+<\/code> and read https:\/\/disclaimer\.[^\s<]+\./)
    expect(html).toContain(`read ${disclaimerUrl()}.`)
    // The form is a block of its own (no paragraph around it) and appears once.
    expect(html.split(FORM_OPEN)).toHaveLength(2)
    expect(html).not.toMatch(/<p>\s*<form/)
    expect(html).toContain('A second  renders nothing.')
    expect(html).toContain('{{placeholder}}')
    expect(html).toContain('<b>raw HTML</b>')
    expect(html).not.toContain('SCANTORPH')
    // The form tells the visitor what is stored and for how long.
    const retention = Number(stackValue('SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS'))
    expect(html).toContain(
      retention > 0 ? `decided requests are deleted after ${retention} days` : 'decided requests are kept until an administrator deletes them',
    )

    // The example of the UI's "Insert example" renders with its form.
    const example = ok(await previewDisclaimer(adminApi, { format: 'markdown', title: '', content: DISCLAIMER_EXAMPLE_MARKDOWN }), 'previewDisclaimer')
    expect(example.html).toContain('<title>Scanning disclaimer</title>')
    expect(example.html).toContain(FORM_OPEN)
    expect(example.html).toContain(`This page: ${disclaimerUrl()}`)
  })

  test(
    'HTML content is the whole document with the placeholders substituted, the form only where it is asked for',
    { tag: ['@DISC-002'] },
    async ({ adminApi }) => {
      const content = '<!doctype html><html><head><title>Own page</title></head><body><p id="ip">{{visitorIp}}</p>{{optOutForm}}{{optOutForm}}</body></html>'
      const { html } = ok(await previewDisclaimer(adminApi, { format: 'html', title: 'ignored', content }), 'previewDisclaimer')
      expect(html.startsWith('<!doctype html><html><head><title>Own page</title></head><body><p id="ip">')).toBe(true)
      expect(html).not.toContain('ignored')
      expect(html).not.toContain('scantor-disclaimer')
      expect(html.split(FORM_OPEN)).toHaveLength(2)
      expect(html.endsWith('</form>\n</body></html>') || html.endsWith('</form></body></html>')).toBe(true)

      // Without the placeholder there is no form; the previewed content decides, not the saved one.
      const plain = ok(await previewDisclaimer(adminApi, { format: 'html', title: '', content: '<p>{{disclaimerUrl}}</p>' }), 'previewDisclaimer')
      expect(plain.html).toBe(`<p>${disclaimerUrl()}</p>`)

      // The preview body has the bounds of the saved content.
      for (const body of [
        { format: 'markdown', title: 'no content' },
        { format: 'text', title: '', content: '' },
        { format: 'html', title: '', content: 'x'.repeat(131_073) },
      ]) {
        issuesOf(await previewDisclaimer(adminApi, body))
      }
    },
  )
})

test.describe('instance info', () => {
  test('getInstanceInfo names the published disclaimer page and whether its form is active', { tag: ['@DISC-007'] }, async ({ api, apiKeyApi, adminApi }) => {
    for (const client of [api, apiKeyApi, adminApi]) {
      const info = ok(await client.getInstanceInfo(), 'getInstanceInfo')
      expect(info.disclaimer).toEqual({ url: disclaimerUrl(), formActive: true })
    }
  })
})
