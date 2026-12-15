import { describe, expect, it } from 'vitest'
import { previewDisclaimerBody, updateDisclaimerBody } from '#shared/schemas/disclaimer'
import {
  approveOptOutRequestBody,
  checkOptOutBody,
  createOptOutBody,
  deleteOptOutRequestsQuery,
  exportOptOutsQuery,
  getOptOutBlocklistQuery,
  importOptOutsBody,
  listOptOutRequestsQuery,
  listOptOutsQuery,
  OPT_OUT_IMPORT_MAX_ENTRIES,
  OPT_OUT_IMPORT_MAX_ISSUES,
  OPT_OUT_REQUEST_MAX_TARGETS,
  optOutIdParams,
  optOutRequestIdParams,
  refreshOptOutsBody,
  rejectOptOutRequestBody,
  updateOptOutBody,
} from '#shared/schemas/opt-outs'
import { DISCLAIMER_CONTENT_MAX_BYTES } from '#shared/utils/disclaimer'
import { optOutTargetProblemMessage } from '#shared/utils/opt-out-targets'
import { readRepoFile } from '../helpers/repo'

// Request schemas of the disclaimer and opt-outs tags (docs/api.md): targets are canonicalized by the shared parser,
// client blocks are canonical /24 and /48 ranges, and the bounds of every field hold.

const ID = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b'

/** The issues of a failed parse as `path: message`. */
function issues(schema: { safeParse(value: unknown): { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } } }, value: unknown) {
  const result = schema.safeParse(value)
  return result.success ? [] : result.error!.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
}

describe('opt-out targets in bodies', () => {
  it('canonicalizes the target of createOptOut and checkOptOut', () => {
    expect(createOptOutBody.parse({ target: ' 2001:DB8::1 ' })).toEqual({ target: { kind: 'ip', value: '2001:db8::1' } })
    expect(createOptOutBody.parse({ target: 'Example.org', blockAddresses: false, note: ' mail from the operator ', confirm: true })).toEqual({
      target: { kind: 'domain', value: 'example.org' },
      blockAddresses: false,
      note: 'mail from the operator',
      confirm: true,
    })
    expect(checkOptOutBody.parse({ target: '198.51.100.7/24' })).toEqual({ target: { kind: 'cidr', value: '198.51.100.0/24' } })
  })

  it('reports a refused target with the parser’s message at its path', () => {
    expect(issues(createOptOutBody, { target: '10.0.0.1' })).toEqual([`target: ${optOutTargetProblemMessage('special')}`])
    expect(issues(checkOptOutBody, { target: 'co.uk' })).toEqual([`target: ${optOutTargetProblemMessage('publicSuffix')}`])
    expect(issues(createOptOutBody, { target: 'x'.repeat(301) })).toHaveLength(1)
    expect(issues(createOptOutBody, { target: '198.51.100.7', confirm: 'yes' })).toHaveLength(1)
    expect(issues(createOptOutBody, { target: '198.51.100.7', extra: 1 })).toHaveLength(1)
    expect(issues(createOptOutBody, {})).toHaveLength(1)
  })
})

describe('updateOptOut and rejectOptOutRequest', () => {
  it('takes blockAddresses and/or a note; null clears the note', () => {
    expect(updateOptOutBody.parse({ blockAddresses: true })).toEqual({ blockAddresses: true })
    expect(updateOptOutBody.parse({ note: null })).toEqual({ note: null })
    expect(issues(updateOptOutBody, {})).toEqual([': at least one of blockAddresses or note is required'])
    expect(issues(updateOptOutBody, { note: '' })).toHaveLength(1)
    expect(issues(updateOptOutBody, { note: 'x'.repeat(1001) })).toHaveLength(1)
    expect(updateOptOutBody.parse({ note: 'x'.repeat(1000) }).note).toHaveLength(1000)
  })

  it('takes an optional note to reject', () => {
    expect(rejectOptOutRequestBody.parse({})).toEqual({})
    expect(rejectOptOutRequestBody.parse({ note: 'not the owner' })).toEqual({ note: 'not the owner' })
    expect(issues(rejectOptOutRequestBody, { reason: 'x' })).toHaveLength(1)
  })
})

describe('approveOptOutRequest', () => {
  it('approves every target without a selection', () => {
    expect(approveOptOutRequestBody.parse({})).toEqual({})
    expect(approveOptOutRequestBody.parse({ note: 'ok', confirm: true })).toEqual({ note: 'ok', confirm: true })
  })

  it('canonicalizes the selected targets', () => {
    expect(approveOptOutRequestBody.parse({ targets: [{ value: 'EXAMPLE.org.', blockAddresses: false }, { value: 'as064500' }] })).toEqual({
      targets: [{ value: { kind: 'domain', value: 'example.org' }, blockAddresses: false }, { value: { kind: 'asn', value: 'AS64500' } }],
    })
  })

  it('refuses a canonical target twice at the later index', () => {
    expect(issues(approveOptOutRequestBody, { targets: [{ value: 'example.org' }, { value: '198.51.100.7' }, { value: 'Example.Org.' }] })).toEqual([
      'targets.2.value: duplicate target',
    ])
    expect(issues(approveOptOutRequestBody, { targets: [{ value: '192.0.2.1/32' }, { value: '192.0.2.1' }] })).toEqual(['targets.1.value: duplicate target'])
  })

  it('reports refused targets and the bounds of the selection', () => {
    expect(issues(approveOptOutRequestBody, { targets: [{ value: 'example.org' }, { value: 'localhost' }] })).toEqual([
      `targets.1.value: ${optOutTargetProblemMessage('reservedName')}`,
    ])
    expect(issues(approveOptOutRequestBody, { targets: [] })).toHaveLength(1)
    const tooMany = Array.from({ length: OPT_OUT_REQUEST_MAX_TARGETS + 1 }, (_, i) => ({ value: `198.51.100.${i + 1}` }))
    expect(issues(approveOptOutRequestBody, { targets: tooMany })).toHaveLength(1)
    expect(issues(approveOptOutRequestBody, { targets: [{ value: 'example.org', extra: true }] })).toHaveLength(1)
    expect(OPT_OUT_REQUEST_MAX_TARGETS).toBe(32)
  })
})

describe('list, delete and blocklist queries', () => {
  it('filters requests by state, text and a canonical client block', () => {
    expect(listOptOutRequestsQuery.parse({ state: 'pending', q: ' example ', limit: '5' })).toEqual({ state: 'pending', q: 'example', limit: 5 })
    expect(listOptOutRequestsQuery.parse({ clientBlock: '203.0.113.0/24' })).toEqual({ clientBlock: '203.0.113.0/24' })
    expect(listOptOutRequestsQuery.parse({ clientBlock: '2001:db8:1::/48' })).toEqual({ clientBlock: '2001:db8:1::/48' })
    for (const clientBlock of ['203.0.113.7/24', '203.0.113.0/25', '203.0.113.0', '2001:db8:1::/64', '2001:DB8:1::/48', '2001:db8:1:0::/48', 'x']) {
      expect(issues(listOptOutRequestsQuery, { clientBlock }), clientBlock).toEqual(['clientBlock: must be a canonical IPv4 /24 or IPv6 /48'])
    }
    expect(issues(listOptOutRequestsQuery, { state: 'expired' })).toHaveLength(1)
    expect(issues(listOptOutRequestsQuery, { q: '   ' })).toHaveLength(1)
    expect(issues(listOptOutRequestsQuery, { q: 'x'.repeat(254) })).toHaveLength(1)
  })

  it('deletes only the pending requests of one client block', () => {
    expect(deleteOptOutRequestsQuery.parse({ state: 'pending', clientBlock: '203.0.113.0/24' })).toEqual({ state: 'pending', clientBlock: '203.0.113.0/24' })
    expect(issues(deleteOptOutRequestsQuery, { state: 'approved', clientBlock: '203.0.113.0/24' })).toHaveLength(1)
    expect(issues(deleteOptOutRequestsQuery, { state: 'pending' })).toHaveLength(1)
    expect(issues(deleteOptOutRequestsQuery, { clientBlock: '203.0.113.0/24' })).toHaveLength(1)
  })

  it('filters opt-outs by kind and text', () => {
    expect(listOptOutsQuery.parse({ kind: 'asn', q: 'AS645', cursor: 'abc_-1' })).toEqual({ kind: 'asn', q: 'AS645', cursor: 'abc_-1' })
    expect(issues(listOptOutsQuery, { kind: 'url' })).toHaveLength(1)
    expect(issues(listOptOutsQuery, { state: 'pending' })).toHaveLength(1)
  })

  it('adds the prefixes to the blocklist on request and refreshes fully by default', () => {
    expect(getOptOutBlocklistQuery.parse({ prefixes: 'true' })).toEqual({ prefixes: true })
    expect(getOptOutBlocklistQuery.parse({})).toEqual({})
    expect(issues(getOptOutBlocklistQuery, { prefixes: '1' })).toHaveLength(1)
    expect(refreshOptOutsBody.parse({})).toEqual({})
    expect(refreshOptOutsBody.parse({ full: false })).toEqual({ full: false })
    expect(issues(refreshOptOutsBody, { full: 'no' })).toHaveLength(1)
  })

  it('takes uuids as path parameters', () => {
    expect(optOutIdParams.parse({ optOutId: ID })).toEqual({ optOutId: ID })
    expect(optOutRequestIdParams.parse({ optOutRequestId: ID })).toEqual({ optOutRequestId: ID })
    expect(issues(optOutIdParams, { optOutId: 'blocklist' })).toHaveLength(1)
    expect(issues(optOutRequestIdParams, { requestId: ID })).toHaveLength(2)
  })
})

describe('export and import of the opt-out list', () => {
  it('exports JSON by default, or text', () => {
    expect(exportOptOutsQuery.parse({})).toEqual({ format: 'json' })
    expect(exportOptOutsQuery.parse({ format: 'text' })).toEqual({ format: 'text' })
    expect(issues(exportOptOutsQuery, { format: 'csv' })).toHaveLength(1)
    expect(issues(exportOptOutsQuery, { kind: 'ip' })).toHaveLength(1)
  })

  it('takes the entries of an export file as they are and canonicalizes raw targets', () => {
    const exported = {
      kind: 'domain',
      value: 'example.org',
      blockAddresses: false,
      note: 'mail of the NOC',
      createdAt: '2026-10-21T09:10:00.000Z',
      updatedAt: '2026-10-21T09:10:00.000Z',
    }
    expect(importOptOutsBody.parse({ optOuts: [exported, { value: ' 2001:DB8::1 ', note: null }, { value: 'AS064500' }], confirm: true })).toEqual({
      optOuts: [
        { ...exported, value: { kind: 'domain', value: 'example.org' } },
        { value: { kind: 'ip', value: '2001:db8::1' }, note: null },
        { value: { kind: 'asn', value: 'AS64500' } },
      ],
      confirm: true,
    })
    // duplicates are merged by the service, not refused
    expect(importOptOutsBody.parse({ optOuts: [{ value: 'example.org' }, { value: 'Example.org.' }] }).optOuts).toHaveLength(2)
  })

  it('reports every refused entry at its path, a kind that is not the parsed one included', () => {
    expect(
      issues(importOptOutsBody, {
        optOuts: [
          { value: 'example.org' },
          { value: '10.0.0.1' },
          { value: '198.51.100.7/32', kind: 'cidr' },
          { value: 'co.uk', kind: 'domain' },
          { value: 'example.net', kind: 'url' },
          { value: 'example.com', extra: 1 },
          'example.info',
          { value: 'example.org', note: '' },
          { value: 'x'.repeat(301) },
          { value: 'example.org', createdAt: 'x'.repeat(65) },
        ],
      }),
    ).toEqual([
      `optOuts.1.value: ${optOutTargetProblemMessage('special')}`,
      'optOuts.2.kind: does not match the kind of the value (ip)',
      `optOuts.3.value: ${optOutTargetProblemMessage('publicSuffix')}`,
      expect.stringMatching(/^optOuts\.4\.kind: /),
      expect.stringMatching(/^optOuts\.5: /),
      expect.stringMatching(/^optOuts\.6: /),
      expect.stringMatching(/^optOuts\.7\.note: /),
      expect.stringMatching(/^optOuts\.8\.value: /),
      expect.stringMatching(/^optOuts\.9\.createdAt: /),
    ])
  })

  it('bounds the entries of an import', () => {
    expect(OPT_OUT_IMPORT_MAX_ENTRIES).toBe(10_000)
    expect(OPT_OUT_IMPORT_MAX_ISSUES).toBe(100)
    expect(issues(importOptOutsBody, { optOuts: [] })).toHaveLength(1)
    expect(issues(importOptOutsBody, {})).toHaveLength(1)
    expect(issues(importOptOutsBody, { optOuts: [{ value: 'example.org' }], replace: true })).toHaveLength(1)
    const many = Array.from({ length: OPT_OUT_IMPORT_MAX_ENTRIES }, () => ({ value: 'example.org' }))
    expect(importOptOutsBody.parse({ optOuts: many }).optOuts).toHaveLength(OPT_OUT_IMPORT_MAX_ENTRIES)
    expect(issues(importOptOutsBody, { optOuts: [...many, { value: 'example.org' }] })).toEqual([expect.stringMatching(/^optOuts: /)])
  })

  it('takes as many entries as the CLI sends in one part of an import', () => {
    const constant = /\bconst OptOutImportMaxEntries = (\d+)\n/.exec(readRepoFile('internal/api/types_optouts.go'))
    expect(constant, 'OptOutImportMaxEntries in internal/api/types_optouts.go').not.toBeNull()
    expect(Number(constant![1])).toBe(OPT_OUT_IMPORT_MAX_ENTRIES)
  })
})

describe('disclaimer bodies', () => {
  it('merges an update with at least one of the four fields', () => {
    expect(updateDisclaimerBody.parse({ enabled: true })).toEqual({ enabled: true })
    expect(updateDisclaimerBody.parse({ title: '  Research scans  ', revision: 3 })).toEqual({ title: 'Research scans', revision: 3 })
    expect(updateDisclaimerBody.parse({ title: '' })).toEqual({ title: '' })
    expect(issues(updateDisclaimerBody, {})).toEqual([': at least one of enabled, format, title or content is required'])
    expect(issues(updateDisclaimerBody, { revision: 3 })).toEqual([': at least one of enabled, format, title or content is required'])
    expect(issues(updateDisclaimerBody, { format: 'text' })).toHaveLength(1)
    expect(issues(updateDisclaimerBody, { title: 'x'.repeat(201) })).toHaveLength(1)
    expect(issues(updateDisclaimerBody, { enabled: true, revision: -1 })).toHaveLength(1)
    expect(issues(updateDisclaimerBody, { enabled: true, url: 'https://disclaimer.example.com' })).toHaveLength(1)
  })

  it('bounds the content in UTF-8 bytes', () => {
    expect(updateDisclaimerBody.parse({ content: 'x'.repeat(DISCLAIMER_CONTENT_MAX_BYTES) }).content).toHaveLength(DISCLAIMER_CONTENT_MAX_BYTES)
    expect(issues(updateDisclaimerBody, { content: 'x'.repeat(DISCLAIMER_CONTENT_MAX_BYTES + 1) })).toEqual(['content: must be at most 128 KiB'])
    // 65 537 two-byte characters: fewer characters than the cap, more bytes
    expect(issues(updateDisclaimerBody, { content: 'é'.repeat(65_537) })).toEqual(['content: must be at most 128 KiB'])
  })

  it('previews the complete unsaved content', () => {
    expect(previewDisclaimerBody.parse({ format: 'html', title: 't', content: '<p>{{visitorIp}}</p>' })).toEqual({
      format: 'html',
      title: 't',
      content: '<p>{{visitorIp}}</p>',
    })
    expect(issues(previewDisclaimerBody, { format: 'markdown', content: '' })).toHaveLength(1)
    expect(issues(previewDisclaimerBody, { format: 'markdown', title: '', content: '', enabled: true })).toHaveLength(1)
  })
})
