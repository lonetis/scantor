import { describe, expect, it } from 'vitest'
import {
  DISCLAIMER_CONTENT_MAX_BYTES,
  DISCLAIMER_EXAMPLE_MARKDOWN,
  DISCLAIMER_PLACEHOLDER_PATTERN,
  DISCLAIMER_PLACEHOLDERS,
  hasOptOutFormPlaceholder,
  utf8Length,
} from '#shared/utils/disclaimer'

// The placeholders and bounds of the disclaimer content, shared by the schemas, the disclaimer listener and the UI.

describe('utf8Length', () => {
  it('counts UTF-8 bytes, not characters', () => {
    expect(utf8Length('')).toBe(0)
    expect(utf8Length('abc')).toBe(3)
    expect(utf8Length('é')).toBe(2)
    expect(utf8Length('€')).toBe(3)
    expect(utf8Length('中文')).toBe(6)
    expect(utf8Length('😀')).toBe(4)
  })
})

describe('placeholders', () => {
  it('finds the opt-out form placeholder with inner whitespace, every time', () => {
    for (const content of ['{{optOutForm}}', 'x {{ optOutForm }} y', '{{\toptOutForm\n}}']) {
      expect(hasOptOutFormPlaceholder(content), content).toBe(true)
      expect(hasOptOutFormPlaceholder(content), `${content} (again)`).toBe(true)
    }
    for (const content of ['', '{{optOutform}}', '{optOutForm}', '{{ opt OutForm }}', '{{disclaimerUrl}}']) {
      expect(hasOptOutFormPlaceholder(content), content).toBe(false)
    }
  })

  it('matches the three placeholders and nothing else', () => {
    expect(DISCLAIMER_PLACEHOLDER_PATTERN.global).toBe(true)
    const names = [...'{{optOutForm}} {{ disclaimerUrl }} {{visitorIp}} {{unknown}} {{optOutForm'.matchAll(DISCLAIMER_PLACEHOLDER_PATTERN)].map(
      (match) => match[1],
    )
    expect(names).toEqual(['optOutForm', 'disclaimerUrl', 'visitorIp'])
    expect(DISCLAIMER_PLACEHOLDERS).toEqual(['optOutForm', 'disclaimerUrl', 'visitorIp'])
  })
})

describe('DISCLAIMER_EXAMPLE_MARKDOWN', () => {
  it('uses every placeholder and ends with the opt-out form', () => {
    const names = [...DISCLAIMER_EXAMPLE_MARKDOWN.matchAll(DISCLAIMER_PLACEHOLDER_PATTERN)].map((match) => match[1])
    expect(new Set(names)).toEqual(new Set(DISCLAIMER_PLACEHOLDERS))
    expect(DISCLAIMER_EXAMPLE_MARKDOWN.startsWith('# About these connections\n')).toBe(true)
    expect(DISCLAIMER_EXAMPLE_MARKDOWN.endsWith('{{optOutForm}}')).toBe(true)
    expect(hasOptOutFormPlaceholder(DISCLAIMER_EXAMPLE_MARKDOWN)).toBe(true)
    expect(utf8Length(DISCLAIMER_EXAMPLE_MARKDOWN)).toBeLessThan(DISCLAIMER_CONTENT_MAX_BYTES)
  })
})
