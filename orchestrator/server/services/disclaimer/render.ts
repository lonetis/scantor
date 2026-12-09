import { randomBytes } from 'node:crypto'
import { Marked } from 'marked'
import { DISCLAIMER_PLACEHOLDER_PATTERN, type DisclaimerPlaceholder } from '#shared/utils/disclaimer'
import type { DisclaimerFormat } from '#shared/utils/enums'
import { escapeHtml } from '../../utils/html'
import { formBlock, type OptOutFormValues, successBlock } from './form'
import type { DisclaimerState } from './settings'

/*
 * The renderer of the disclaimer page (docs/api.md §4.24, §9; security.md DSC-2, DSC-6). Rendering has two parts:
 *
 *   prepare  once per (revision, format, formActive): every placeholder of the disclaimer content becomes a sentinel
 *            `SCANTORPH<nonce><n>X` (letters and digits only, so Markdown leaves it alone; the nonce is random per
 *            preparation, so content cannot forge one), Markdown is rendered with `marked` into the built-in layout,
 *            HTML content is the whole document;
 *   render   per request: one regex pass replaces the sentinels with the form slot (its first occurrence only), the
 *            escaped disclaimer URL and the escaped visitor address. Inserted values are never scanned again, so a
 *            visitor value that contains a sentinel stays text.
 *
 * Admin-written Markdown and HTML are not sanitized: admins are trusted to write the page, and its CSP runs no script
 * (headers.ts). Unknown `{{…}}` stay as written.
 */

export type FormSlot = { kind: 'form'; values?: Partial<OptOutFormValues>; errors?: string[] } | { kind: 'success'; reference: string }

export interface RenderInput {
  format: DisclaimerFormat
  title: string
  content: string
  disclaimerUrl: string
  visitorIp: string
  /** false: every {{optOutForm}} renders as nothing */
  formActive: boolean
  slot: FormSlot
}

/** The per-revision part of a page: the complete document with sentinels instead of placeholders. */
export interface PreparedPage {
  nonce: string
  template: string
}

const PLACEHOLDER_INDEX: Record<DisclaimerPlaceholder, number> = { optOutForm: 0, disclaimerUrl: 1, visitorIp: 2 }

export const LAYOUT_CSS = [
  ':root{color-scheme:light dark;--fg:#0f172a;--muted:#475569;--bg:#f8fafc;--card:#fff;--line:#cbd5e1;--accent:#15803d;--err:#b91c1c}',
  '@media (prefers-color-scheme:dark){:root{--fg:#e2e8f0;--muted:#94a3b8;--bg:#0f172a;--card:#1e293b;--line:#334155;--accent:#4ade80;--err:#f87171}}',
  'body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 ui-sans-serif,system-ui,sans-serif}',
  '.scantor-disclaimer{max-width:46rem;margin:0 auto;padding:2.5rem 1.25rem 4rem}',
  '.scantor-disclaimer a{color:var(--accent)}',
  '.scantor-disclaimer code{font-family:ui-monospace,monospace;font-size:.9em}',
  '.scantor-disclaimer pre{overflow:auto;padding:.75rem;border:1px solid var(--line);border-radius:.5rem}',
  '.scantor-disclaimer table{border-collapse:collapse}.scantor-disclaimer td,.scantor-disclaimer th{border:1px solid var(--line);padding:.25rem .5rem}',
  '.scantor-opt-out{margin:1.5rem 0;padding:1.25rem;border:1px solid var(--line);border-radius:.75rem;background:var(--card)}',
  '.scantor-opt-out-field{margin:0 0 1rem}',
  '.scantor-opt-out-field label{display:block;font-weight:600;margin:0 0 .25rem}',
  '.scantor-opt-out-field input,.scantor-opt-out-field textarea{box-sizing:border-box;width:100%;padding:.5rem;border:1px solid var(--line);border-radius:.375rem;background:transparent;color:inherit;font:inherit}',
  '.scantor-opt-out-field textarea{font-family:ui-monospace,monospace}',
  '.scantor-opt-out-hint{margin:.25rem 0 0;color:var(--muted);font-size:.875rem}',
  '.scantor-opt-out-submit{padding:.5rem 1rem;border:0;border-radius:.375rem;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}',
  '.scantor-opt-out-errors{margin:0 0 1rem;color:var(--err)}',
  '.scantor-opt-out-success{border-color:var(--accent)}',
].join('\n')

/** Raw HTML stays (admin-authored); GitHub-flavoured Markdown without hard line breaks. */
const markdown = new Marked({ gfm: true, breaks: false })

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<link rel="icon" href="data:,">
<title>${escapeHtml(title || 'Scanning disclaimer')}</title>
<style>${LAYOUT_CSS}</style>
</head>
<body>
<main class="scantor-disclaimer">
${body}
</main>
</body>
</html>
`
}

function sentinel(nonce: string, index: number): string {
  return `SCANTORPH${nonce}${index}X`
}

/** Prepares the per-revision template of a page (Markdown rendered, placeholders turned into sentinels). */
export function prepareDisclaimerPage(input: Pick<RenderInput, 'format' | 'title' | 'content' | 'formActive'>): PreparedPage {
  const nonce = randomBytes(8).toString('hex')
  const formSentinel = sentinel(nonce, PLACEHOLDER_INDEX.optOutForm)
  const source = input.content.replace(DISCLAIMER_PLACEHOLDER_PATTERN, (_match, name: DisclaimerPlaceholder) => sentinel(nonce, PLACEHOLDER_INDEX[name]))
  let template: string
  if (input.format === 'html') {
    template = source
  } else {
    // The form is a block: a paragraph that holds only its placeholder is replaced by the form itself.
    const body = (markdown.parse(source, { async: false }) as string).replace(new RegExp(`<p>\\s*${formSentinel}\\s*</p>`, 'g'), formSentinel)
    template = layout(input.title, body.trimEnd())
  }
  if (!input.formActive) template = template.replaceAll(formSentinel, '')
  return { nonce, template }
}

/** Renders a prepared page for one request: one regex pass over the template. */
export function renderPreparedPage(
  page: PreparedPage,
  input: Pick<RenderInput, 'disclaimerUrl' | 'visitorIp' | 'formActive' | 'slot'> & { retentionDays: number },
): string {
  const { slot } = input
  const slotHtml = !input.formActive ? '' : slot.kind === 'form' ? formBlock(slot.values, slot.errors, input.retentionDays) : successBlock(slot.reference)
  let formRendered = false
  return page.template.replace(new RegExp(`SCANTORPH${page.nonce}([0-2])X`, 'g'), (_match, index: string) => {
    if (index === '1') return escapeHtml(input.disclaimerUrl)
    if (index === '2') return escapeHtml(input.visitorIp)
    if (formRendered) return ''
    formRendered = true
    return slotHtml
  })
}

let cached: { key: string; page: PreparedPage } | null = null

/** The prepared page of the current disclaimer content, prepared once per `${revision}:${format}:${formActive}`. */
export function cachedDisclaimerPage(state: DisclaimerState): PreparedPage {
  const doc = state.doc
  const format = doc?.format ?? 'markdown'
  const key = `${doc?.revision ?? 0}:${format}:${state.formActive}`
  if (cached?.key !== key) {
    cached = { key, page: prepareDisclaimerPage({ format, title: doc?.title ?? '', content: doc?.content ?? '', formActive: state.formActive }) }
  }
  return cached.page
}

export function clearDisclaimerPageCache(): void {
  cached = null
}

/** Prepares and renders without the cache (the admin preview, tests). */
export function renderDisclaimerPage(input: RenderInput & { retentionDays: number }): string {
  return renderPreparedPage(prepareDisclaimerPage(input), input)
}

export const STATUS_PAGES = {
  badRequest: { title: 'Bad request', message: 'The request could not be understood.' },
  notFound: { title: 'Not found', message: 'There is nothing here.' },
  methodNotAllowed: { title: 'Method not allowed', message: 'This method is not allowed here.' },
  tooManyRequests: { title: 'Too many requests', message: 'Too many requests from your address. Please try again later.' },
  unavailable: { title: 'Temporarily unavailable', message: 'The page is temporarily unavailable. Please try again later.' },
} as const satisfies Record<'badRequest' | 'notFound' | 'methodNotAllowed' | 'tooManyRequests' | 'unavailable', { title: string; message: string }>

/** A status page in the built-in layout. */
export function renderStatusPage(page: { title: string; message: string }): string {
  return layout(page.title, `<h1>${escapeHtml(page.title)}</h1><p>${escapeHtml(page.message)}</p>`)
}
