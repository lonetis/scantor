import { beforeEach, describe, expect, it, vi } from 'vitest'
import { collectionsOf, config, createStore, optOutDoc, REQUEST_ID, resetStore, resolution, T0 } from './helpers'

// The export of the opt-out list (docs/api.md tag opt-outs): every opt-out by kind and value with what an import needs,
// never ids, request links, admins or resolutions; as the JSON file or as one canonical value per line.

const store = createStore()
vi.mock('../../../server/utils/mongo', () => ({ useCollections: () => collectionsOf(store) }))
vi.mock('../../../server/utils/config', () => ({ useConfig: () => config }))

const { exportOptOuts, renderOptOutExport } = await import('../../../server/services/opt-outs/transfer')

const NOW = new Date('2026-10-22T07:30:00.000Z')
const LATER = new Date(T0.getTime() + 60_000)

beforeEach(async () => {
  resetStore(store)
  await store.optOuts.insertMany([
    optOutDoc({ kind: 'ip', value: '192.0.2.10', createdAt: LATER, updatedAt: LATER }),
    optOutDoc({ kind: 'domain', value: 'example.org', note: 'mail of the NOC', optOutRequestId: REQUEST_ID }),
    optOutDoc({
      kind: 'asn',
      value: 'AS64500',
      resolution: resolution({ prefixes: ['198.51.100.0/24'], prefixCount: 1, ipv4Addresses: 256 }),
    }),
    optOutDoc({ kind: 'domain', value: 'cdn.example', blockAddresses: false, updatedBy: '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f' }),
    optOutDoc({ kind: 'cidr', value: '198.51.100.0/24' }),
    optOutDoc({ kind: 'ip', value: '2001:db8::10' }),
  ])
})

describe('exportOptOuts', () => {
  it('lists every opt-out by kind and value with what an import needs, and nothing of this master', async () => {
    const file = await exportOptOuts(NOW)
    expect(file).toEqual({
      format: 'scantor-opt-outs',
      version: 1,
      exportedAt: '2026-10-22T07:30:00.000Z',
      count: 6,
      optOuts: [
        { kind: 'asn', value: 'AS64500', blockAddresses: true, note: null, createdAt: T0.toISOString(), updatedAt: T0.toISOString() },
        { kind: 'cidr', value: '198.51.100.0/24', blockAddresses: true, note: null, createdAt: T0.toISOString(), updatedAt: T0.toISOString() },
        { kind: 'domain', value: 'cdn.example', blockAddresses: false, note: null, createdAt: T0.toISOString(), updatedAt: T0.toISOString() },
        { kind: 'domain', value: 'example.org', blockAddresses: true, note: 'mail of the NOC', createdAt: T0.toISOString(), updatedAt: T0.toISOString() },
        { kind: 'ip', value: '192.0.2.10', blockAddresses: true, note: null, createdAt: LATER.toISOString(), updatedAt: LATER.toISOString() },
        { kind: 'ip', value: '2001:db8::10', blockAddresses: true, note: null, createdAt: T0.toISOString(), updatedAt: T0.toISOString() },
      ],
    })
    // one read of the list, on the unique index's order, without the resolutions
    expect(store.optOuts.filters).toEqual([{}])
  })

  it('exports an empty list', async () => {
    store.optOuts.docs.splice(0)
    expect(await exportOptOuts(NOW)).toMatchObject({ count: 0, optOuts: [] })
    expect(await renderOptOutExport('text', NOW)).toMatchObject({ body: '' })
  })
})

describe('renderOptOutExport', () => {
  it('renders the JSON file indented with a dated file name', async () => {
    const rendered = await renderOptOutExport('json', NOW)
    expect(rendered).toMatchObject({ contentType: 'application/json', fileName: 'scantor-opt-outs-20261022.json' })
    expect(rendered.body.endsWith('}\n')).toBe(true)
    expect(rendered.body).toContain('\n  "format": "scantor-opt-outs",\n')
    expect(JSON.parse(rendered.body)).toEqual(await exportOptOuts(NOW))
  })

  it('renders one canonical value per line in the same order', async () => {
    expect(await renderOptOutExport('text', NOW)).toEqual({
      contentType: 'text/plain; charset=utf-8',
      fileName: 'scantor-opt-outs-20261022.txt',
      body: 'AS64500\n198.51.100.0/24\ncdn.example\nexample.org\n192.0.2.10\n2001:db8::10\n',
    })
  })
})
