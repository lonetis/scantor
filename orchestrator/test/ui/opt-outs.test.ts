import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Disclaimer } from '../../shared/types/disclaimer'
import type { OptOut, OptOutRequestTarget, OptOutResolution, OptOutTargetPreview } from '../../shared/types/opt-outs'
import { NODE_OPT_OUT_ERRORS, OPT_OUT_EXCLUSION_CODES, OPT_OUT_RESOLUTION_ERRORS, OPT_OUT_TARGET_KINDS } from '../../shared/utils/enums'
import { needsOptOutConfirmation, optOutCoverageOf } from '../../shared/utils/opt-out-targets'
import {
  NODE_OPT_OUT_MISSING_TEXT,
  OPT_OUT_KIND_ITEMS,
  OPT_OUT_KIND_LABELS,
  OPT_OUT_REQUEST_STATE_ITEMS,
  approveRequestBody,
  cnameTarget,
  coverageFromDetails,
  coverageWarnings,
  coverageWarningsOf,
  coversText,
  defaultApproveChoices,
  defaultBlockAddresses,
  disclaimerUnpublishedReasons,
  exclusionText,
  issueTargetIndex,
  linkedOptOuts,
  masterHostText,
  nodeOptOutErrorText,
  nodeOptOutSummary,
  nodeOptOutWarning,
  optOutFormStatus,
  optOutImportBody,
  optOutImportCoverage,
  optOutImportIssueText,
  optOutImportSummary,
  optOutKindLabel,
  optOutListLocation,
  optOutRequestLink,
  previewText,
  readOptOutImport,
  rebaseApproveChoices,
  requestContact,
  resolutionErrorText,
  resolverOptOutText,
  shownOptOutRequest,
  visibleTargets,
} from '../../app/utils/opt-outs'

// Opt-outs and the disclaimer page in the UI (docs/ui.md §5.26, §5.27): labels, the COVERS texts, previews, the
// confirmation thresholds of a broad selection (docs/api.md §4.25), approval choices and bodies, the input, preview and
// body of an import, the links between requests and opt-outs, and the texts of resolutions and node reports.

const AT = '2026-10-21T09:00:05.000Z'
const REQUEST_ID = '0f8a4f7e-5b6c-4d3e-9a2b-1c0d9e8f7a6b'
const OTHER_REQUEST_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'

function resolution(fields: Partial<OptOutResolution> = {}): OptOutResolution {
  return {
    state: 'resolved',
    at: AT,
    addresses: null,
    prefixCount: null,
    changedAt: null,
    ipv4Addresses: null,
    cname: null,
    error: null,
    excluded: null,
    ...fields,
  }
}

function optOut(fields: Partial<OptOut> & Pick<OptOut, 'kind' | 'value'>): Pick<OptOut, 'kind' | 'value' | 'blockAddresses' | 'resolution'> {
  return { blockAddresses: true, resolution: null, ...fields }
}

function preview(fields: Partial<OptOutTargetPreview> = {}): OptOutTargetPreview {
  return { addresses: null, prefixCount: null, ipv4Addresses: null, cname: null, masterHost: null, error: null, at: AT, ...fields }
}

function target(kind: OptOutRequestTarget['kind'], value: string, previewFields: Partial<OptOutTargetPreview> | null = null): OptOutRequestTarget {
  return { kind, value, preview: previewFields === null ? null : preview(previewFields) }
}

describe('kind labels and filters', () => {
  it('labels every target kind', () => {
    expect(OPT_OUT_KIND_LABELS).toEqual({ ip: 'IP address', cidr: 'CIDR range', domain: 'Domain', asn: 'AS number' })
    for (const kind of OPT_OUT_TARGET_KINDS) expect(optOutKindLabel(kind)).toBe(OPT_OUT_KIND_LABELS[kind])
    expect(optOutKindLabel('future\u001b[31m')).toBe('future')
  })

  it('offers the filters of the two list tabs in the documented order', () => {
    expect(OPT_OUT_REQUEST_STATE_ITEMS.map((item) => item.label)).toEqual(['Pending', 'Approved', 'Rejected', 'Any'])
    expect(OPT_OUT_KIND_ITEMS.map((item) => item.label)).toEqual(['Any', 'IP address', 'CIDR range', 'Domain', 'AS number'])
  })
})

describe('coversText (the CLI COVERS column)', () => {
  it('counts the addresses of IPv4 addresses and ranges', () => {
    expect(coversText(optOut({ kind: 'ip', value: '192.0.2.10' }))).toBe('1 address')
    expect(coversText(optOut({ kind: 'cidr', value: '198.51.100.0/24' }))).toBe('256 addresses')
    expect(coversText(optOut({ kind: 'cidr', value: '11.0.0.0/8' }))).toBe('16,777,216 addresses')
  })

  it('names IPv6 addresses and ranges instead of counting them', () => {
    expect(coversText(optOut({ kind: 'ip', value: '2001:db8::1' }))).toBe('IPv6 address')
    expect(coversText(optOut({ kind: 'cidr', value: '2001:db8::/32' }))).toBe('IPv6 range')
  })

  it('counts the resolved addresses of a domain, or says DNS only', () => {
    expect(coversText(optOut({ kind: 'domain', value: 'example.org', resolution: resolution({ addresses: ['192.0.2.10', '2001:db8::10'] }) }))).toBe(
      '2 addresses',
    )
    expect(coversText(optOut({ kind: 'domain', value: 'example.org', resolution: resolution({ addresses: ['192.0.2.10'] }) }))).toBe('1 address')
    expect(coversText(optOut({ kind: 'domain', value: 'example.org', blockAddresses: false, resolution: resolution({ addresses: ['192.0.2.10'] }) }))).toBe(
      'DNS only',
    )
    expect(coversText(optOut({ kind: 'domain', value: 'example.org', resolution: resolution({ state: 'pending', at: null }) }))).toBe('–')
  })

  it('counts the prefixes of an AS number, "–" before its first resolution', () => {
    expect(coversText(optOut({ kind: 'asn', value: 'AS64496', resolution: resolution({ prefixCount: 2 }) }))).toBe('2 prefixes')
    expect(coversText(optOut({ kind: 'asn', value: 'AS64496', resolution: resolution({ prefixCount: 1 }) }))).toBe('1 prefix')
    expect(coversText(optOut({ kind: 'asn', value: 'AS64496', resolution: resolution({ state: 'pending', at: null }) }))).toBe('–')
  })

  it('names an exclusion by a cap apart from the failure of a lookup (resolution.excluded)', () => {
    for (const code of OPT_OUT_EXCLUSION_CODES) expect(exclusionText(code), code).toMatch(/^excluded by a cap: /)
    expect(exclusionText('tooManyPrefixes')).toBe('excluded by a cap: the blocklist would hold too many prefixes')
    expect(exclusionText('tooManyAddresses')).toBe('excluded by a cap: the blocklist would cover too many addresses')
    expect(exclusionText('somethingNew\u001b[31m')).toBe('excluded by a cap (somethingNew)')
    expect(exclusionText(null)).toBeNull()
    // The exclusion codes are not failures: an excluded entry whose last lookup failed shows both.
    for (const code of OPT_OUT_EXCLUSION_CODES) expect(OPT_OUT_RESOLUTION_ERRORS as readonly string[], code).not.toContain(code)
  })
})

describe('previewText', () => {
  it('reads ranges from their value, also before their preview', () => {
    expect(previewText(target('cidr', '198.51.100.0/24'))).toBe('256 addresses')
    expect(previewText(target('cidr', '198.51.100.0/24', { ipv4Addresses: 256 }))).toBe('256 addresses')
    expect(previewText(target('cidr', '2001:db8::/48', {}))).toBe('IPv6 range')
    expect(previewText(target('ip', '192.0.2.7', {}))).toBe('1 address')
  })

  it('lists the addresses of a domain and summarizes an AS number', () => {
    expect(previewText(target('domain', 'example.org', { addresses: ['192.0.2.10', '2001:db8::10'], ipv4Addresses: 1 }))).toBe('192.0.2.10, 2001:db8::10')
    expect(previewText(target('domain', 'example.org', { addresses: [], ipv4Addresses: 0 }))).toBe('no addresses')
    expect(previewText(target('asn', 'AS64496', { prefixCount: 2, ipv4Addresses: 128 }))).toBe('2 prefixes · 128 IPv4 addresses')
  })

  it('says when a domain or AS number has no preview yet, and why a lookup failed', () => {
    expect(previewText(target('domain', 'example.org'))).toBe('not looked up yet')
    expect(previewText(target('asn', 'AS64498', { error: 'asnHttpError' }))).toBe('failed: RIPEstat answered with an error')
    expect(previewText(target('domain', 'example.org', { error: 'dnsTimeout' }))).toBe('failed: the DNS lookup timed out')
  })

  it('names the alias target and the master host of a preview', () => {
    expect(cnameTarget(preview({ cname: ['alias.scantor.test', 'edge.cdn.scantor.test'] }))).toBe('edge.cdn.scantor.test')
    expect(cnameTarget(preview({ cname: [] }))).toBeNull()
    expect(cnameTarget(null)).toBeNull()
    expect(masterHostText(preview({ masterHost: 'scantor.example.com' }))).toBe('covers master host scantor.example.com')
    expect(masterHostText(preview())).toBeNull()
  })

  it('has a text for every resolution error code', () => {
    for (const code of OPT_OUT_RESOLUTION_ERRORS) expect(resolutionErrorText(code), code).not.toBe(code)
    expect(resolutionErrorText('asnTooManyPrefixes')).toBe('RIPEstat announced more prefixes than an AS number may have')
    expect(resolutionErrorText('somethingNew')).toBe('somethingNew')
    expect(resolutionErrorText(null)).toBeNull()
  })
})

describe('coverageWarnings (the confirmation thresholds, docs/api.md §4.25)', () => {
  it('warns beyond 65 536 IPv4 addresses, not at it', () => {
    expect(coverageWarnings([{ kind: 'cidr', value: '11.0.0.0/16', blockAddresses: true }])).toEqual([])
    expect(coverageWarnings([{ kind: 'cidr', value: '11.0.0.0/15', blockAddresses: true }])).toEqual(['This covers 131,072 IPv4 addresses'])
    // The sum of the selection counts, domains with address blocking included.
    expect(
      coverageWarnings([
        { kind: 'cidr', value: '11.0.0.0/16', blockAddresses: true },
        { kind: 'ip', value: '192.0.2.1', blockAddresses: true },
      ]),
    ).toEqual(['This covers 65,537 IPv4 addresses'])
    expect(coverageWarnings([{ kind: 'domain', value: 'example.org', blockAddresses: true, ipv4Addresses: 70_000 }])).toEqual([
      'This covers 70,000 IPv4 addresses',
    ])
    expect(coverageWarnings([{ kind: 'domain', value: 'example.org', blockAddresses: false, ipv4Addresses: 70_000 }])).toEqual([])
  })

  it('warns exactly when the server needs a confirmation (the shared count of shared/utils/opt-out-targets.ts)', () => {
    const selections = [
      [{ kind: 'cidr' as const, value: '11.0.0.0/16', blockAddresses: true }],
      [{ kind: 'cidr' as const, value: '11.0.0.0/15', blockAddresses: true }],
      [{ kind: 'cidr' as const, value: '2001:db8::/32', blockAddresses: true }],
      [{ kind: 'cidr' as const, value: '2001:da8::/31', blockAddresses: true }],
      [{ kind: 'asn' as const, value: 'AS64496', blockAddresses: true }],
      [{ kind: 'domain' as const, value: 'example.org', blockAddresses: true, ipv4Addresses: 65_537 }],
      [{ kind: 'ip' as const, value: '192.0.2.1', blockAddresses: true }],
    ]
    for (const selection of selections) {
      const coverage = optOutCoverageOf(selection)
      expect(coverageWarnings(selection).length > 0, selection[0]!.value).toBe(needsOptOutConfirmation(coverage))
      expect(coverageWarningsOf(coverage)).toEqual(coverageWarnings(selection))
    }
  })

  it('warns for an IPv6 range shorter than /32 and for any AS number', () => {
    expect(coverageWarnings([{ kind: 'cidr', value: '2001:db8::/32', blockAddresses: true }])).toEqual([])
    expect(coverageWarnings([{ kind: 'cidr', value: '2001:da8::/31', blockAddresses: true }])).toEqual(['This includes an IPv6 range shorter than /32'])
    expect(coverageWarnings([{ kind: 'asn', value: 'AS64496', blockAddresses: true }])).toEqual(['AS numbers cover every prefix their operator announces'])
    expect(
      coverageWarnings([
        { kind: 'asn', value: 'AS64496', blockAddresses: true },
        { kind: 'cidr', value: '2001:da8::/31', blockAddresses: true },
      ]),
    ).toEqual(['This includes an IPv6 range shorter than /32', 'AS numbers cover every prefix their operator announces'])
  })

  it('reads the coverage of a 422 confirmationRequired answer', () => {
    expect(coverageFromDetails({ ipv4Addresses: 70_000, ipv6Prefixes: 0, asns: 0 })).toEqual({ ipv4Addresses: 70_000, ipv6Prefixes: 0, asns: 0 })
    expect(coverageFromDetails({ ipv4Addresses: '1' })).toBeNull()
  })
})

describe('approveRequestBody', () => {
  const targets = [
    target('domain', 'example.org', { addresses: ['192.0.2.10'], ipv4Addresses: 1 }),
    target('domain', 'alias.scantor.test', { addresses: ['198.51.100.78'], ipv4Addresses: 1, cname: ['edge.cdn.scantor.test'] }),
    target('cidr', '198.51.100.0/24', {}),
  ]
  const defaults = defaultApproveChoices(targets)

  it('defaults address blocking to off for a domain whose CNAME chain leaves it', () => {
    expect(defaults).toEqual([
      { selected: true, blockAddresses: true },
      { selected: true, blockAddresses: false },
      { selected: true, blockAddresses: true },
    ])
    expect(defaultBlockAddresses(target('cidr', '198.51.100.0/24', { cname: ['x.example'] }))).toBe(true)
  })

  it('sends no targets when every target is approved and none is a domain', () => {
    const ranges = [target('cidr', '198.51.100.0/24', {}), target('asn', 'AS64496', { prefixCount: 2, ipv4Addresses: 512 })]
    expect(approveRequestBody(ranges, defaultApproveChoices(ranges))).toEqual({ body: {}, indexes: [0, 1] })
    expect(approveRequestBody(ranges, defaultApproveChoices(ranges), { note: '  ok  ', confirm: true })).toEqual({
      body: { note: 'ok', confirm: true },
      indexes: [0, 1],
    })
  })

  it("always states each domain's switch, so the server stores what the dialog shows", () => {
    expect(approveRequestBody(targets, defaults)).toEqual({
      body: {
        targets: [{ value: 'example.org', blockAddresses: true }, { value: 'alias.scantor.test', blockAddresses: false }, { value: '198.51.100.0/24' }],
      },
      indexes: [0, 1, 2],
    })
    // A domain the preview job had not looked up when the dialog opened: the switch shows on, so the body says on,
    // whatever default the server would take from the preview it stored meanwhile (a CNAME chain: off).
    const unseen = [target('domain', 'cdn-alias.example')]
    expect(approveRequestBody(unseen, defaultApproveChoices(unseen)).body.targets).toEqual([{ value: 'cdn-alias.example', blockAddresses: true }])
  })

  it('sends the selected targets when one is left out or a switch differs from its default', () => {
    const subset = defaults.map((choice, index) => (index === 0 ? { ...choice, selected: false } : choice))
    expect(approveRequestBody(targets, subset)).toEqual({
      body: { targets: [{ value: 'alias.scantor.test', blockAddresses: false }, { value: '198.51.100.0/24' }] },
      indexes: [1, 2],
    })
    const dnsOnly = defaults.map((choice, index) => (index === 0 ? { ...choice, blockAddresses: false } : choice))
    expect(approveRequestBody(targets, dnsOnly).body.targets).toEqual([
      { value: 'example.org', blockAddresses: false },
      { value: 'alias.scantor.test', blockAddresses: false },
      { value: '198.51.100.0/24' },
    ])
  })

  it('maps the issue paths of the server to the request targets', () => {
    expect(issueTargetIndex('targets.1.value', [1, 2])).toBe(2)
    expect(issueTargetIndex('targets.0', [0, 1, 2])).toBe(0)
    expect(issueTargetIndex('targets.5.value', [1, 2])).toBeNull()
    expect(issueTargetIndex('note', [0])).toBeNull()
  })
})

describe('rebaseApproveChoices (the fresh copy the approve dialog reads)', () => {
  const row = [target('domain', 'cdn-alias.example'), target('domain', 'example.org'), target('cidr', '198.51.100.0/24', {})]
  const fresh = [
    target('domain', 'cdn-alias.example', { addresses: ['198.51.100.78'], ipv4Addresses: 1, cname: ['edge.cdn.scantor.test'] }),
    target('domain', 'example.org', { addresses: ['192.0.2.10'], ipv4Addresses: 1 }),
    target('cidr', '198.51.100.0/24', {}),
  ]

  it('gives an untouched switch the default of the preview that arrived meanwhile', () => {
    expect(rebaseApproveChoices(row, fresh, defaultApproveChoices(row))).toEqual(defaultApproveChoices(fresh))
    expect(defaultApproveChoices(fresh).map((choice) => choice.blockAddresses)).toEqual([false, true, true])
  })

  it('keeps a switch the admin changed and every checkbox', () => {
    const choices = [
      { selected: true, blockAddresses: true },
      { selected: false, blockAddresses: false },
      { selected: false, blockAddresses: true },
    ]
    // The first switch still shows the old default (on): it follows the fresh one (off). The second was turned off by
    // hand: it stays off, although the fresh default is on.
    expect(rebaseApproveChoices(row, fresh, choices)).toEqual([
      { selected: true, blockAddresses: false },
      { selected: false, blockAddresses: false },
      { selected: false, blockAddresses: true },
    ])
    const turnedOn = rebaseApproveChoices(fresh, fresh, [{ selected: true, blockAddresses: true }, ...choices.slice(1)])
    expect(turnedOn[0]).toEqual({ selected: true, blockAddresses: true })
  })

  it('starts a target it cannot match from its default', () => {
    expect(rebaseApproveChoices([], fresh, [])).toEqual(defaultApproveChoices(fresh))
    expect(rebaseApproveChoices([target('domain', 'other.example')], fresh.slice(0, 1), [{ selected: false, blockAddresses: true }])).toEqual([
      { selected: true, blockAddresses: false },
    ])
  })
})

describe('imports of the opt-out list (the import dialog)', () => {
  const SPECIAL = 'private, local and other special-purpose addresses cannot be opted out'
  const exportFile = (optOuts: unknown[], fields: Record<string, unknown> = {}) =>
    JSON.stringify({ format: 'scantor-opt-outs', version: 1, exportedAt: AT, count: optOuts.length, optOuts, ...fields }, null, 2)

  it('reads one target per line with the shared parser: canonical values, comments and blank lines skipped, repeats once', () => {
    const draft = readOptOutImport('\uFEFF# from the operator\r\nExample.ORG.\r\n\r\n198.51.100.7/24\nexample.org\n  as64500  \n')
    expect(draft.format).toBe('text')
    expect(draft.issues).toEqual([])
    expect(draft.entries.map(({ place, plain, entry }) => [place, plain, entry])).toEqual([
      ['Line 2', true, { value: 'example.org' }],
      ['Line 4', true, { value: '198.51.100.0/24' }],
      ['Line 6', true, { value: 'AS64500' }],
    ])
    expect(optOutImportSummary(draft)).toBe('3 targets: 1 CIDR range, 1 domain, 1 AS number')
  })

  it('names the refused lines and the limit of an import', () => {
    expect(readOptOutImport('example.org\n10.0.0.1\n').issues).toEqual([`Line 2: ${SPECIAL}`])
    const many = Array.from({ length: 10_001 }, (_, index) => `host-${index}.example`).join('\n')
    expect(readOptOutImport(many).issues).toEqual([
      'An import takes at most 10,000 targets: split the list, or import it with scantor opt-outs import, which sends it in parts.',
    ])
  })

  it('reads an export file with the settings of its entries and drops the timestamps the import ignores', () => {
    const draft = readOptOutImport(
      exportFile([
        { kind: 'domain', value: 'example.org', blockAddresses: false, note: 'from a mail', createdAt: AT, updatedAt: AT },
        { kind: 'ip', value: '192.0.2.10', blockAddresses: true, note: null, createdAt: AT, updatedAt: AT },
      ]),
    )
    expect(draft).toMatchObject({ format: 'json', issues: [] })
    expect(draft.entries.map(({ place, plain, entry }) => [place, plain, entry])).toEqual([
      ['Entry 1', false, { value: 'example.org', kind: 'domain', blockAddresses: false, note: 'from a mail' }],
      ['Entry 2', false, { value: '192.0.2.10', kind: 'ip', blockAddresses: true, note: null }],
    ])
    expect(optOutImportSummary(draft)).toBe('2 targets: 1 IP address, 1 domain')
  })

  it('reads a JSON array of targets and entries; entries of one target count once', () => {
    const draft = readOptOutImport('[ "example.org", {"value": "EXAMPLE.org", "note": "again"}, "AS64500" ]')
    expect(draft.entries.map(({ plain, entry }) => [plain, entry])).toEqual([
      [true, { value: 'example.org' }],
      [false, { value: 'example.org', note: 'again' }],
      [true, { value: 'AS64500' }],
    ])
    expect(optOutImportSummary(draft)).toBe('2 targets: 1 domain, 1 AS number')
  })

  it('refuses what the server refuses, entry by entry, and input that is no export', () => {
    const draft = readOptOutImport(
      JSON.stringify([
        { value: '10.0.0.1' },
        { value: 'example.org', kind: 'ip' },
        { value: 'example.org', resolution: null },
        { value: 'example.org', blockAddresses: 'yes' },
        { value: 'example.org', note: '  ' },
        { value: 7 },
        42,
      ]),
    )
    expect(draft.entries).toEqual([])
    expect(draft.issues).toEqual([
      `Entry 1: ${SPECIAL}`,
      'Entry 2: kind does not match the kind of the value (domain)',
      'Entry 3: unknown field resolution',
      'Entry 4: blockAddresses must be true or false',
      'Entry 5: note must have 1 to 1,000 characters',
      'Entry 6: value must be a string',
      'Entry 7: must be a target or an object with its value',
    ])
    expect(readOptOutImport('{"optOuts": [').issues).toEqual(['The input is not valid JSON.'])
    expect(readOptOutImport(exportFile([], { format: 'other' })).issues).toEqual(['The JSON is not an export file of the opt-out list.'])
    expect(readOptOutImport(exportFile([], { version: 2 })).issues).toEqual(['The export file has another version; this master reads version 1.'])
    expect(readOptOutImport('{"format": "scantor-opt-outs"}').issues).toEqual(['The export file has no optOuts list.'])
    expect(readOptOutImport(JSON.stringify(Array.from({ length: 10_001 }, () => 'example.org'))).issues).toEqual([
      'The input has 10,001 entries; an import takes at most 10,000: split the list, or import it with scantor opt-outs import, which sends it in parts.',
    ])
    expect(readOptOutImport('  \n').entries).toEqual([])
  })

  it("gives plain targets the dialog's address blocking (domains) and note; export entries keep theirs", () => {
    const draft = readOptOutImport('[ "example.org", "192.0.2.10", {"value": "example.net", "blockAddresses": true, "note": "kept"} ]')
    expect(optOutImportBody(draft, { blockAddresses: false, note: '  from the operator  ' })).toEqual({
      optOuts: [
        { value: 'example.org', blockAddresses: false, note: 'from the operator' },
        { value: '192.0.2.10', note: 'from the operator' },
        { value: 'example.net', blockAddresses: true, note: 'kept' },
      ],
    })
    expect(optOutImportBody(draft, { blockAddresses: true, note: ' ', confirm: true })).toEqual({
      optOuts: [{ value: 'example.org', blockAddresses: true }, { value: '192.0.2.10' }, { value: 'example.net', blockAddresses: true, note: 'kept' }],
      confirm: true,
    })
  })

  it('warns about the coverage of every target, as if all were new', () => {
    const draft = readOptOutImport('203.0.112.0/15\nexample.org\nAS64500\nAS64500\n')
    const items = optOutImportCoverage(draft, false)
    expect(items).toEqual([
      { kind: 'cidr', value: '203.0.0.0/15', blockAddresses: true },
      { kind: 'domain', value: 'example.org', blockAddresses: false },
      { kind: 'asn', value: 'AS64500', blockAddresses: true },
    ])
    expect(coverageWarnings(items)).toEqual(['This covers 131,072 IPv4 addresses', 'AS numbers cover every prefix their operator announces'])
    expect(coverageWarnings(optOutImportCoverage(readOptOutImport('example.org\n198.51.100.0/24'), true))).toEqual([])
  })

  it("names the server's issues by the line or entry they are about", () => {
    const places = ['Line 2', 'Line 5']
    expect(optOutImportIssueText({ path: 'optOuts.1.value', message: 'covers a host of this master (scantor.example)' }, places)).toBe(
      'Line 5: covers a host of this master (scantor.example)',
    )
    expect(optOutImportIssueText({ path: 'optOuts.0.note', message: 'Too big' }, places)).toBe('Line 2: note: Too big')
    expect(optOutImportIssueText({ path: 'optOuts.0', message: 'Invalid input' }, places)).toBe('Line 2: Invalid input')
    expect(optOutImportIssueText({ path: 'optOuts.9.value', message: 'x' }, places)).toBe('optOuts.9.value: x')
    expect(optOutImportIssueText({ path: 'optOuts', message: 'Too big' }, places)).toBe('optOuts: Too big')
    expect(optOutImportIssueText({ path: '', message: 'request validation failed' }, places)).toBe('request validation failed')
  })
})

describe('the request dialogs', () => {
  const row = { id: REQUEST_ID, state: 'pending' }
  const loaded = { id: REQUEST_ID, state: 'approved' }

  it('show the loaded copy, else the row they were opened from', () => {
    expect(shownOptOutRequest(REQUEST_ID, loaded, row, false)).toBe(loaded)
    expect(shownOptOutRequest(REQUEST_ID, null, row, false)).toBe(row)
    expect(shownOptOutRequest(REQUEST_ID, { id: OTHER_REQUEST_ID, state: 'pending' }, row, false)).toBe(row)
    expect(shownOptOutRequest(REQUEST_ID, null, { id: OTHER_REQUEST_ID, state: 'pending' }, false)).toBeNull()
    expect(shownOptOutRequest(null, loaded, row, false)).toBeNull()
  })

  it('show nothing once the read of the request answered 404, so a stale row offers no approval', () => {
    expect(shownOptOutRequest(REQUEST_ID, null, row, true)).toBeNull()
    expect(shownOptOutRequest(REQUEST_ID, loaded, row, true)).toBeNull()
  })
})

describe('links between requests and opt-outs', () => {
  const ids = ['a1b2c3d4-0000-4000-8000-000000000001', 'a1b2c3d4-0000-4000-8000-000000000002', 'a1b2c3d4-0000-4000-8000-000000000003']

  it('names the opt-outs of a request from its optOuts, in optOutIds order, and marks removed ones', () => {
    const request = {
      optOutIds: ids,
      optOuts: [
        { id: ids[2]!, kind: 'asn' as const, value: 'AS64496' },
        { id: ids[0]!, kind: 'domain' as const, value: 'example.org' },
      ],
    }
    expect(linkedOptOuts(request)).toEqual([
      { id: ids[0], optOut: { id: ids[0], kind: 'domain', value: 'example.org' } },
      { id: ids[1], optOut: null },
      { id: ids[2], optOut: { id: ids[2], kind: 'asn', value: 'AS64496' } },
    ])
    expect(linkedOptOuts({ optOutIds: [], optOuts: [] })).toEqual([])
  })

  it('links an opt-out to the list tab searched for it, without the request that closes the dialog', () => {
    expect(optOutListLocation({ value: 'example.org' })).toEqual({ path: '/admin/opt-outs', query: { tab: 'list', q: 'example.org' } })
    expect(Object.keys(optOutListLocation({ value: 'example.org' }).query)).not.toContain('request')
  })

  it('links an opt-out to its request while the request exists (optOutRequestState)', () => {
    expect(optOutRequestLink({ optOutRequestId: REQUEST_ID, optOutRequestState: 'approved' })).toBe(`/admin/opt-outs?tab=requests&request=${REQUEST_ID}`)
    expect(optOutRequestLink({ optOutRequestId: REQUEST_ID, optOutRequestState: 'pending' })).toBe(`/admin/opt-outs?tab=requests&request=${REQUEST_ID}`)
    expect(optOutRequestLink({ optOutRequestId: REQUEST_ID, optOutRequestState: null })).toBeNull()
    expect(optOutRequestLink({ optOutRequestId: null, optOutRequestState: null })).toBeNull()
  })

  // Closing the route-driven request dialog replaces the route, which cancels the push a RouterLink started in the
  // same click: the link would close the dialog and never open the list tab.
  it('let the links of the request dialog close it by their route, not by a click handler', () => {
    const source = readFileSync(join(__dirname, '../../app/components/OptOutRequestModal.vue'), 'utf8')
    const links = [...source.matchAll(/<NuxtLink\b[^>]*>/g)].map((match) => match[0])
    expect(links.length).toBeGreaterThan(0)
    for (const link of links) expect(link).not.toMatch(/@click|v-on:click/)
  })
})

describe('request rows', () => {
  it('shows the first three targets and counts the rest', () => {
    expect(visibleTargets(['a', 'b', 'c', 'd', 'e'])).toEqual({ shown: ['a', 'b', 'c'], more: 2 })
    expect(visibleTargets(['a'])).toEqual({ shown: ['a'], more: 0 })
  })

  it('names the email, else the name, as text', () => {
    expect(requestContact({ email: 'noc@example.org', name: 'Jane' })).toBe('noc@example.org')
    expect(requestContact({ email: null, name: 'Jane\u001b]52;c;Zm9v\u0007' })).toBe('Jane')
    expect(requestContact({ email: null, name: null })).toBeNull()
  })
})

describe('node reports', () => {
  it('has a text for every error code a daemon reports', () => {
    for (const code of NODE_OPT_OUT_ERRORS) expect(nodeOptOutErrorText(code), code).not.toBe(code)
    expect(nodeOptOutErrorText('bridgeNotFound')).toBe('The helper sees no worker bridge (rootless Docker?)')
    expect(nodeOptOutErrorText('noNft')).toBe('nft is missing in the daemon image')
    expect(nodeOptOutErrorText('fetchFailed')).toBe('A newer list could not be fetched; the previous one is enforced')
    expect(nodeOptOutErrorText(null)).toBeNull()
  })

  it('warns in the nodes table about a table that is not applied or a stale list', () => {
    expect(nodeOptOutWarning({ state: 'failed', error: 'nftFailed' })).toBe('Opt-out list not applied (nft refused the opt-out table; see the daemon log)')
    expect(nodeOptOutWarning({ state: 'failed', error: null })).toBe('Opt-out list not applied')
    expect(nodeOptOutWarning({ state: 'applied', error: 'fetchFailed' })).toBe(
      'Opt-out list stale (A newer list could not be fetched; the previous one is enforced)',
    )
    expect(nodeOptOutWarning({ state: 'applied', error: null })).toBeNull()
    expect(nodeOptOutWarning({ state: 'disabled', error: null })).toBeNull()
    // A missing report is not judged here: nothing may be required.
    expect(nodeOptOutWarning(undefined)).toBeNull()
  })

  it('names both causes of a missing report: a daemon that just started, and one older than opt-out enforcement', () => {
    expect(NODE_OPT_OUT_MISSING_TEXT).toBe(
      'Opt-out enforcement not reported yet: the daemon has not learnt the list since it started, or it is older than opt-out enforcement and needs an upgrade',
    )
  })

  it('summarizes the table of a node and the domains its resolver refuses', () => {
    const report = { state: 'applied' as const, revision: 7, v4: 2, v6: 1, domains: 1, networks: ['scantor-egress', 'scantor-sandbox'] }
    expect(nodeOptOutSummary(report)).toBe('revision 7 · 2 IPv4 prefixes, 1 IPv6 prefix, 1 domain · on scantor-egress, scantor-sandbox')
    expect(nodeOptOutSummary({ ...report, state: 'failed', revision: null, networks: [] })).toBe(
      'no revision enforced · 2 IPv4 prefixes, 1 IPv6 prefix, 1 domain',
    )
    expect(nodeOptOutSummary({ ...report, state: 'disabled' })).toBe('no opt-out table')
    expect(resolverOptOutText({ optOutDomains: 3, blocked: 0 })).toBe('refuses 3 opted-out domains')
    expect(resolverOptOutText({ optOutDomains: 1, blocked: 12 })).toBe('refuses 1 opted-out domain · 12 queries refused')
    expect(resolverOptOutText({ optOutDomains: 0, blocked: 5 })).toBeNull()
    expect(resolverOptOutText(null)).toBeNull()
  })
})

describe('the disclaimer page', () => {
  const page: Disclaimer = {
    url: 'https://disclaimer.example.com',
    enabled: true,
    format: 'markdown',
    title: '',
    content: '# Hi\n\n{{optOutForm}}',
    revision: 3,
    published: true,
    formActive: true,
    updatedAt: AT,
    updatedBy: null,
  }

  it('names why the page is not published', () => {
    expect(disclaimerUnpublishedReasons(page)).toEqual([])
    expect(disclaimerUnpublishedReasons({ url: null, enabled: false, content: '  ' })).toEqual([
      'SCANTOR_DISCLAIMER_URL is empty',
      'disabled',
      'the content is empty',
    ])
  })

  it('says whether the opt-out form takes requests and why not', () => {
    expect(optOutFormStatus(page)).toEqual({ active: true, text: 'Opt-out form active' })
    expect(optOutFormStatus({ published: false, formActive: false }).text).toBe('Opt-out form inactive: the page is not published')
    expect(optOutFormStatus({ published: true, formActive: false }).text).toBe('Opt-out form inactive: the content has no {{optOutForm}}')
  })
})
