import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DISCLAIMER_EXAMPLE_MARKDOWN } from '../../../shared/utils/disclaimer'
import type { DisclaimerDoc } from '../../../server/types/documents'

// The renderer of the disclaimer page (docs/api.md §4.24, security.md DSC-2, DSC-6, DSC-11): placeholders become
// sentinels once per revision, `marked` renders Markdown once per revision, and every request is one substitution pass
// with escaped values that are never scanned again.

const markedCalls = vi.hoisted(() => ({ count: 0 }))

vi.mock('marked', async (importOriginal) => {
  const actual = await importOriginal<typeof import('marked')>()
  class CountingMarked extends actual.Marked {
    constructor(...args: ConstructorParameters<typeof actual.Marked>) {
      super(...args)
      const parse = this.parse.bind(this)
      this.parse = ((...parseArgs: Parameters<typeof parse>) => {
        markedCalls.count++
        return parse(...parseArgs)
      }) as typeof this.parse
    }
  }
  return { ...actual, Marked: CountingMarked }
})

const {
  cachedDisclaimerPage,
  clearDisclaimerPageCache,
  LAYOUT_CSS,
  prepareDisclaimerPage,
  renderDisclaimerPage,
  renderPreparedPage,
  renderStatusPage,
  STATUS_PAGES,
} = await import('../../../server/services/disclaimer/render')
const { disclaimerStateOf } = await import('../../../server/services/disclaimer/settings')

const URL_ = 'https://disclaimer.example.com'
const IP = '203.0.113.7'
const FORM_START = '<form class="scantor-opt-out" id="opt-out" method="post" action="/opt-out#opt-out" accept-charset="utf-8">'

function render(content: string, overrides: Partial<Parameters<typeof renderDisclaimerPage>[0]> = {}): string {
  return renderDisclaimerPage({
    format: 'markdown',
    title: 'Research scans',
    content,
    disclaimerUrl: URL_,
    visitorIp: IP,
    formActive: true,
    slot: { kind: 'form' },
    retentionDays: 90,
    ...overrides,
  })
}

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1
}

beforeEach(() => {
  markedCalls.count = 0
  clearDisclaimerPageCache()
})

describe('renderDisclaimerPage (markdown)', () => {
  it('renders the example into the built-in layout with the escaped title, URL, address and the form as a block', () => {
    const html = render(DISCLAIMER_EXAMPLE_MARKDOWN, { title: 'Scans <by> "us"' })
    expect(html.startsWith('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n')).toBe(true)
    expect(html).toContain('<meta name="referrer" content="same-origin">')
    expect(html).toContain('<title>Scans &lt;by&gt; &quot;us&quot;</title>')
    expect(html).toContain(`<style>${LAYOUT_CSS}</style>`)
    expect(html).toContain('<main class="scantor-disclaimer">\n<h1>About these connections</h1>')
    // The parts to adapt stay visible text (raw HTML such as <your organisation> would vanish in the browser).
    expect(html).toContain('<strong>[your organisation]</strong>')
    expect(html).toContain('to study [your topic].')
    expect(html).toContain(`<code>${IP}</code>`)
    expect(html).toContain(`This page: ${URL_}`)
    // The paragraph that held only the placeholder is replaced by the form itself.
    expect(html).toContain(`</p>\n${FORM_START}`)
    expect(html).not.toContain(`<p>${FORM_START}`)
    expect(html.endsWith('</form>\n</main>\n</body>\n</html>\n')).toBe(true)
    expect(html).not.toMatch(/SCANTORPH/)
    expect(html).not.toContain('{{')
  })

  it('uses a default title and renders an inline form placeholder in place', () => {
    const html = render('Text before {{ optOutForm }} and after.', { title: '' })
    expect(html).toContain('<title>Scanning disclaimer</title>')
    expect(html).toContain(`<p>Text before ${FORM_START}`)
    expect(html).toContain('</form> and after.</p>')
  })

  it('renders only the first form placeholder; later ones render as nothing', () => {
    const html = render('{{optOutForm}}\n\nmiddle\n\n{{optOutForm}} {{disclaimerUrl}} {{optOutForm}}')
    expect(occurrences(html, FORM_START)).toBe(1)
    expect(html).toContain(`<p> ${URL_} </p>`)
    expect(html).not.toMatch(/SCANTORPH/)
  })

  it('renders no form while the form is not active', () => {
    const html = render('Opt out:\n\n{{optOutForm}}\n\n{{visitorIp}}', { formActive: false })
    expect(html).not.toContain('<form')
    expect(html).toContain(`<p>${IP}</p>`)
    expect(html).not.toMatch(/SCANTORPH/)
  })

  it('keeps unknown placeholders and raw HTML as written', () => {
    const html = render(
      '{{unknown}} and {{ visitorIP }}\n\n<div class="note" data-x="1">raw <b>HTML</b></div>\n\n<img src="https://example.org/logo.png" alt="">',
    )
    expect(html).toContain('{{unknown}} and {{ visitorIP }}')
    expect(html).toContain('<div class="note" data-x="1">raw <b>HTML</b></div>')
    expect(html).toContain('<img src="https://example.org/logo.png" alt="">')
  })

  it('escapes the URL and the address, also inside attributes', () => {
    const html = render('[link]({{disclaimerUrl}}) <a href="{{disclaimerUrl}}">x</a> {{visitorIp}}', {
      disclaimerUrl: 'https://d.example/"><script>alert(1)</script>',
      visitorIp: '<b>&',
    })
    expect(html).not.toContain('<script>')
    expect(html).toContain('href="https://d.example/&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"')
    expect(html).toContain('&lt;b&gt;&amp;')
  })

  it('never rescans an inserted value: a visitor value that contains a sentinel stays text', () => {
    const page = prepareDisclaimerPage({ format: 'markdown', title: 't', content: '{{visitorIp}} {{disclaimerUrl}} {{optOutForm}}', formActive: true })
    const forged = `SCANTORPH${page.nonce}0X`
    const html = renderPreparedPage(page, {
      disclaimerUrl: forged,
      visitorIp: `SCANTORPH${page.nonce}1X`,
      formActive: true,
      slot: { kind: 'form' },
      retentionDays: 90,
    })
    expect(html).toContain(`SCANTORPH${page.nonce}1X ${forged} ${FORM_START}`)
    expect(occurrences(html, FORM_START)).toBe(1)
  })

  it('does not let the content forge a sentinel: the nonce is random per preparation', () => {
    const first = prepareDisclaimerPage({ format: 'html', title: '', content: 'x', formActive: true })
    const second = prepareDisclaimerPage({ format: 'html', title: '', content: 'x', formActive: true })
    expect(first.nonce).toMatch(/^[0-9a-f]{16}$/)
    expect(second.nonce).not.toBe(first.nonce)
    const html = render('SCANTORPH00000000000000000X {{visitorIp}}', { format: 'html' })
    expect(html).toBe(`SCANTORPH00000000000000000X ${IP}`)
  })
})

describe('renderDisclaimerPage (html)', () => {
  it('serves the content as the whole document, only the placeholders replaced', () => {
    const content = '<!doctype html><html><head><title>Own</title></head><body><p>{{visitorIp}}</p>{{optOutForm}}{{optOutForm}}<p>{{unknown}}</p></body></html>'
    const html = render(content, { format: 'html', title: 'ignored' })
    expect(html.startsWith(`<!doctype html><html><head><title>Own</title></head><body><p>${IP}</p>${FORM_START}`)).toBe(true)
    expect(html.endsWith('</form><p>{{unknown}}</p></body></html>')).toBe(true)
    expect(html).not.toContain('ignored')
    expect(html).not.toContain('scantor-disclaimer')
    expect(markedCalls.count).toBe(0)
  })
})

describe('form slot', () => {
  it('shows the success block with the escaped reference instead of the form', () => {
    const html = render('{{optOutForm}}', { slot: { kind: 'success', reference: '6f1d<x>' } })
    expect(html).toContain('<div class="scantor-opt-out scantor-opt-out-success" id="opt-out" role="status">')
    expect(html).toContain('Reference: <code>6f1d&lt;x&gt;</code>')
    expect(html).not.toContain('<form')
  })

  it('shows the submitted values and errors, escaped', () => {
    const html = render('{{optOutForm}}', {
      slot: { kind: 'form', values: { targets: '</textarea><script>', name: '"x"', email: '', message: '' }, errors: ['Line 1 (<b>): bad.'] },
    })
    expect(html).toContain('<li>Line 1 (&lt;b&gt;): bad.</li>')
    expect(html).toContain('&lt;/textarea&gt;&lt;script&gt;</textarea>')
    expect(html).toContain('value="&quot;x&quot;"')
  })

  it.each([
    [90, 'decided requests are deleted after 90 days'],
    [1, 'decided requests are deleted after 1 days'],
    [0, 'decided requests are kept until an administrator deletes them'],
  ])('states the storage of retention %i', (retentionDays, hint) => {
    expect(render('{{optOutForm}}', { retentionDays })).toContain(
      `<p class="scantor-opt-out-hint">To review the request we store your IP address, browser user agent and what you enter; ${hint}.</p>`,
    )
  })
})

describe('cachedDisclaimerPage', () => {
  function doc(revision: number, content = '# Hi\n\n{{optOutForm}}'): DisclaimerDoc {
    const at = new Date('2026-10-21T09:00:00Z')
    return { _id: 'disclaimer', enabled: true, format: 'markdown', title: 'T', content, revision, createdAt: at, updatedAt: at, updatedBy: 'admin' }
  }

  it('renders Markdown once for 1000 requests of an unchanged page, and again for a new revision', () => {
    const state = disclaimerStateOf(doc(3), URL_)
    for (let i = 0; i < 1000; i++) {
      const html = renderPreparedPage(cachedDisclaimerPage(state), {
        disclaimerUrl: URL_,
        visitorIp: `198.51.100.${i % 250}`,
        formActive: true,
        slot: { kind: 'form' },
        retentionDays: 90,
      })
      expect(html).toContain(FORM_START)
    }
    expect(markedCalls.count).toBe(1)
    const next = disclaimerStateOf(doc(4, '# Changed\n\n{{optOutForm}}'), URL_)
    expect(
      renderPreparedPage(cachedDisclaimerPage(next), { disclaimerUrl: URL_, visitorIp: IP, formActive: true, slot: { kind: 'form' }, retentionDays: 90 }),
    ).toContain('<h1>Changed</h1>')
    expect(markedCalls.count).toBe(2)
    // An unpublished state of the same revision (no form) is a page of its own.
    cachedDisclaimerPage(disclaimerStateOf(doc(4, '# Changed\n\n{{optOutForm}}'), null))
    expect(markedCalls.count).toBe(3)
    clearDisclaimerPageCache()
    cachedDisclaimerPage(next)
    expect(markedCalls.count).toBe(4)
  })
})

describe('renderStatusPage', () => {
  it('renders every status page in the layout without request data', () => {
    for (const page of Object.values(STATUS_PAGES)) {
      const html = renderStatusPage(page)
      expect(html).toContain(`<title>${page.title}</title>`)
      expect(html).toContain(`<main class="scantor-disclaimer">\n<h1>${page.title}</h1><p>${page.message}</p>\n</main>`)
    }
    expect(STATUS_PAGES.tooManyRequests).toEqual({ title: 'Too many requests', message: 'Too many requests from your address. Please try again later.' })
  })
})
