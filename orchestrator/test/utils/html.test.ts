import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { badGatewayPage } from '../../server/services/editor/pages'
import { renderApiDocsPage } from '../../server/utils/api-docs'
import { escapeHtml } from '../../server/utils/html'

// The one HTML escaper of the server-rendered pages (security.md DSC-2): the disclaimer page and form, the editor
// listener's pages and the API reference all use utils/html.ts, so no private copy can miss a hardening of it.

const root = fileURLToPath(new URL('../../server', import.meta.url))
const DANGEROUS = `<a href="x" title='y'>&</a>`
const ESCAPED = '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;'

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith('.ts') ? [path] : []
  })
}

describe('escapeHtml', () => {
  it('escapes the five characters of element content and quoted attribute values', () => {
    expect(escapeHtml(DANGEROUS)).toBe(ESCAPED)
    expect(escapeHtml('plain text')).toBe('plain text')
  })

  it('is the only HTML escaper of the server', () => {
    const escapers = sourceFiles(root)
      .filter((file) => /function\s+escapeHtml\b|['"]&amp;['"]/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file))
    expect(escapers).toEqual(['utils/html.ts'])
  })

  it('escapes the editor pages and the API reference through it', () => {
    expect(badGatewayPage(`https://scantor.example.com/${DANGEROUS}`).body).toContain(`https://scantor.example.com/${ESCAPED}`)
    expect(renderApiDocsPage({ title: DANGEROUS, description: DANGEROUS, documentUrl: '/api/docs/openapi.json' })).toContain(`<title>${ESCAPED}</title>`)
  })
})
