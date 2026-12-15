import type { OptOut, OptOutBlocklist } from '#shared/types/opt-outs'
import { ok, type ApiClient } from '../helpers/api-client'
import { waitForJob } from '../helpers/api-scans'
import {
  approveOptOutRequest,
  checkOptOut,
  createOptOut,
  deleteOptOut,
  docIpv4,
  docIpv6,
  errorOf,
  exportOptOuts,
  getOptOut,
  getOptOutBlocklist,
  importOptOuts,
  issuesOf,
  listOptOuts,
  mustCreateOptOut,
  mustImportOptOuts,
  optOutCleanupFixture,
  refreshOptOuts,
  setOptOutFields,
  submitOptOutRequest,
  updateOptOut,
  waitForBlocklist,
  waitForOptOut,
  waitForPreviews,
  withAddressCoverage,
  type OptOutCleanup,
} from '../helpers/opt-outs'
import { expect, test as base } from '../fixtures'

// Opt-outs that cover addresses (docs/api.md tag opt-outs, docs/data-model.md §4.16, §4.23): ip and cidr targets, AS
// numbers expanded through RIPEstat (the fixtures server's fake, SCANTOR_OPT_OUT_ASN_URL) and domains whose addresses
// the refresh resolves (the fixtures DNS, SCANTOR_OPT_OUT_DNS_SERVERS), compiled into the blocklist with its revision
// and requiredRevision. They gate placement on every node in strict mode, so they run in the serial `optouts` project
// after every parallel project, each test inside withAddressCoverage (helpers/opt-outs.ts), and leave nothing behind.

const test = base.extend<{ optOuts: OptOutCleanup }>({ optOuts: optOutCleanupFixture })

test.describe.configure({ timeout: 300_000 })

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** The fixtures DNS zone and RIPEstat fake (tests/docker/fixtures/dns.go, ripestat.go). */
const DOMAIN = 'optout.scantor.test'
const ANNOUNCED = { AS64496: ['203.0.113.0/25', '2001:db8:4000::/36'], AS64497: ['203.0.113.128/26'] } as const

const blocklistOf = async (adminApi: ApiClient): Promise<OptOutBlocklist> => ok(await getOptOutBlocklist(adminApi, { prefixes: true }), 'getOptOutBlocklist')
const v4 = (blocklist: OptOutBlocklist) => blocklist.prefixes?.v4 ?? []
const v6 = (blocklist: OptOutBlocklist) => blocklist.prefixes?.v6 ?? []

test(
  'ip and cidr opt-outs are canonical and need no resolution; adding addresses advances requiredRevision, removing the last one clears it',
  { tag: ['@OPTOUT-001', '@OPTOUT-003'] },
  async ({ adminApi, optOuts }) => {
    await withAddressCoverage(optOuts, async () => {
      // Nothing of the parallel projects covers an address: nothing is required when this test starts.
      const start = await blocklistOf(adminApi)
      expect(start.requiredRevision).toBeNull()
      expect(start.gating).toBe(false)

      const ip = docIpv4()
      let mapped = docIpv4()
      while (mapped === ip) mapped = docIpv4()
      const v6Address = docIpv6()
      const cidr = '203.0.113.200/29'
      const host = '192.0.2.5'
      const created = {
        ip: await mustCreateOptOut(adminApi, optOuts, { target: ip, blockAddresses: false, note: 'from the operator' }),
        mapped: await mustCreateOptOut(adminApi, optOuts, { target: `::ffff:${mapped}` }),
        v6: await mustCreateOptOut(adminApi, optOuts, { target: v6Address.input }),
        cidr: await mustCreateOptOut(adminApi, optOuts, { target: '203.0.113.201/29' }),
        host: await mustCreateOptOut(adminApi, optOuts, { target: `${host}/32` }),
      }
      // blockAddresses is ignored (true) for everything but domains; addresses have no resolution.
      expect(created.ip).toMatchObject({ kind: 'ip', value: ip, blockAddresses: true, note: 'from the operator', resolution: null })
      expect(created.mapped).toMatchObject({ kind: 'ip', value: mapped, resolution: null })
      expect(created.v6).toMatchObject({ kind: 'ip', value: v6Address.canonical })
      expect(created.cidr).toMatchObject({ kind: 'cidr', value: cidr, resolution: null })
      expect(created.host).toMatchObject({ kind: 'ip', value: host })
      expect(errorOf(await createOptOut(adminApi, { target: cidr }), 409, 'alreadyExists').details).toEqual({ id: created.cidr.id })
      expect(issuesOf(await updateOptOut(adminApi, created.ip.id, { blockAddresses: false }))).toEqual([
        'blockAddresses: only domain opt-outs have blockAddresses',
      ])
      expect(ok(await updateOptOut(adminApi, created.ip.id, { note: 'confirmed' }), 'updateOptOut').note).toBe('confirmed')
      const ids = ok(await listOptOuts(adminApi, { kind: 'ip' }), 'listOptOuts').items.map((optOut) => optOut.id)
      expect(ids).toEqual(expect.arrayContaining([created.ip.id, created.mapped.id, created.v6.id, created.host.id]))
      expect(ok(await listOptOuts(adminApi, { kind: 'cidr' }), 'listOptOuts').items.map((optOut) => optOut.id)).toContain(created.cidr.id)

      // The compile: canonical CIDRs with lengths, a new revision, and requiredRevision = that revision.
      const compiled = await waitForBlocklist(
        adminApi,
        'the addresses compiled',
        (blocklist) =>
          [`${ip}/32`, `${mapped}/32`, cidr, `${host}/32`].every((prefix) => v4(blocklist).includes(prefix)) &&
          v6(blocklist).includes(`${v6Address.canonical}/128`),
        { prefixes: true },
      )
      expect(compiled.revision).toBeGreaterThan(start.revision)
      expect(compiled.requiredRevision).toBe(compiled.revision)
      expect(compiled).toMatchObject({ gating: true, empty: false, enforcement: 'strict', error: null })
      expect(compiled.counts.ipv4Addresses).toBeGreaterThanOrEqual(3 + 8)

      // The check answers from the compiled list.
      const address = ok(await checkOptOut(adminApi, ip), 'checkOptOut')
      expect(address).toMatchObject({ covered: true, blocklistRevision: compiled.revision })
      expect(address.matches).toEqual([{ optOutId: created.ip.id, kind: 'ip', value: ip, via: 'address' }])
      const inRange = ok(await checkOptOut(adminApi, '203.0.113.203'), 'checkOptOut')
      expect(inRange.matches).toEqual([{ optOutId: created.cidr.id, kind: 'cidr', value: cidr, via: 'prefix' }])
      expect(ok(await checkOptOut(adminApi, '203.0.113.200/30'), 'checkOptOut').covered).toBe(true)
      // A range only partly inside: not covered, but the overlapping opt-out is named.
      const partly = ok(await checkOptOut(adminApi, '203.0.113.192/27'), 'checkOptOut')
      expect(partly.covered).toBe(false)
      expect(partly.matches.map((match) => match.optOutId)).toContain(created.cidr.id)

      // Removing addresses never gates: removing some keeps requiredRevision, removing the last clears it.
      expect((await deleteOptOut(adminApi, created.host.id)).status).toBe(204)
      const smaller = await waitForBlocklist(adminApi, 'one address removed', (blocklist) => !v4(blocklist).includes(`${host}/32`), { prefixes: true })
      expect(smaller.revision).toBeGreaterThan(compiled.revision)
      expect(smaller.requiredRevision).toBe(compiled.revision)
      for (const optOut of [created.ip, created.mapped, created.v6, created.cidr]) expect((await deleteOptOut(adminApi, optOut.id)).status).toBe(204)
      const cleared = await waitForBlocklist(adminApi, 'every address removed', (blocklist) => blocklist.requiredRevision === null, { prefixes: true })
      expect(v4(cleared)).not.toContain(`${ip}/32`)
      expect(cleared.gating).toBe(false)
      expect(ok(await checkOptOut(adminApi, ip), 'checkOptOut')).toMatchObject({ covered: false, matches: [] })
    })
  },
)

test(
  'the refresh resolves domains and AS numbers into the blocklist automatically and keeps what it had when a lookup fails',
  { tag: ['@OPTOUT-003', '@OPTOUT-001'] },
  async ({ adminApi, optOuts }) => {
    await withAddressCoverage(optOuts, async () => {
      // AS numbers need confirm: true; the RIPEstat fake announces AS64496 and AS64497 and fails for AS64498.
      for (const target of ['AS64496', 'AS64497', 'AS64498']) {
        expect(errorOf(await createOptOut(adminApi, { target }), 422, 'confirmationRequired').details).toEqual({ ipv4Addresses: 0, ipv6Prefixes: 0, asns: 1 })
      }
      const domain = await mustCreateOptOut(adminApi, optOuts, { target: DOMAIN })
      const [as1, as2, as3] = [
        await mustCreateOptOut(adminApi, optOuts, { target: 'AS64496', confirm: true }),
        await mustCreateOptOut(adminApi, optOuts, { target: 'AS064497', confirm: true }),
        await mustCreateOptOut(adminApi, optOuts, { target: 'as64498', confirm: true }),
      ]
      expect([as1.value, as2.value, as3.value]).toEqual(['AS64496', 'AS64497', 'AS64498'])
      expect(as1.resolution).toMatchObject({ state: 'pending', prefixCount: null, changedAt: null })

      // The domain's addresses (both families) and the ASNs' announced prefixes are kept with the time they changed.
      const resolvedDomain = await waitForOptOut(adminApi, domain.id, 'resolved', (optOut) => optOut.resolution?.state === 'resolved')
      expect(resolvedDomain.resolution).toMatchObject({
        addresses: ['198.51.100.77', '2001:db8::77'],
        ipv4Addresses: 1,
        prefixCount: null,
        cname: null,
        error: null,
        at: expect.stringMatching(ISO),
        changedAt: expect.stringMatching(ISO),
      })
      const resolvedAs1 = await waitForOptOut(adminApi, as1.id, 'resolved', (optOut) => optOut.resolution?.state === 'resolved')
      expect(resolvedAs1.resolution).toMatchObject({ prefixCount: 2, ipv4Addresses: 128, error: null, changedAt: expect.stringMatching(ISO) })
      expect(resolvedAs1.resolution!.prefixes).toEqual([...ANNOUNCED.AS64496])
      // The private prefix of AS64497 is dropped.
      const resolvedAs2 = await waitForOptOut(adminApi, as2.id, 'resolved', (optOut) => optOut.resolution?.state === 'resolved')
      expect(resolvedAs2.resolution).toMatchObject({ prefixCount: 1, ipv4Addresses: 64 })
      expect(resolvedAs2.resolution!.prefixes).toEqual([...ANNOUNCED.AS64497])
      const failedAs3 = await waitForOptOut(adminApi, as3.id, 'failed', (optOut) => optOut.resolution?.state === 'failed')
      expect(failedAs3.resolution).toMatchObject({ error: 'asnHttpError', prefixCount: null })
      // Lists carry the counts, never the prefixes.
      const listed = ok(await listOptOuts(adminApi, { kind: 'asn', q: 'AS64496' }), 'listOptOuts').items.find((optOut) => optOut.id === as1.id)!
      expect(listed.resolution).toMatchObject({ prefixCount: 2 })
      expect(listed.resolution!.prefixes).toBeUndefined()

      // Compiled automatically: no acceptance step.
      const compiled = await waitForBlocklist(
        adminApi,
        'the resolved addresses and prefixes compiled',
        (blocklist) =>
          ['198.51.100.77/32', ...ANNOUNCED.AS64496.slice(0, 1), ...ANNOUNCED.AS64497].every((prefix) => v4(blocklist).includes(prefix)) &&
          ['2001:db8::77/128', '2001:db8:4000::/36'].every((prefix) => v6(blocklist).includes(prefix)) &&
          (blocklist.prefixes?.domains ?? []).includes(DOMAIN),
        { prefixes: true },
      )
      expect(compiled.requiredRevision).toBe(compiled.revision)
      const via = async (target: string) => ok(await checkOptOut(adminApi, target), 'checkOptOut').matches.map((match) => [match.optOutId, match.via])
      expect(await via('198.51.100.77')).toContainEqual([domain.id, 'domainAddress'])
      expect(await via('203.0.113.5')).toContainEqual([as1.id, 'asnPrefix'])
      expect(await via('203.0.113.130')).toContainEqual([as2.id, 'asnPrefix'])
      expect(await via(`x.${DOMAIN}`)).toEqual([[domain.id, 'domain']])
      expect(await via('AS64496')).toEqual([[as1.id, 'asn']])

      // A failed lookup keeps what the last success kept: AS64498 had a prefix before RIPEstat started to fail.
      await setOptOutFields(as3.id, {
        resolution: {
          state: 'resolved',
          at: { $date: new Date(Date.now() - 2 * 3_600_000).toISOString() },
          addresses: null,
          prefixes: ['203.0.113.224/27'],
          prefixCount: 1,
          ipv4Addresses: 32,
          changedAt: { $date: new Date(Date.now() - 2 * 3_600_000).toISOString() },
          cname: null,
          emptySince: { v4: null, v6: null },
          error: null,
        },
      })
      const refresh = await refreshOptOuts(adminApi, { full: true })
      expect(refresh.status).toBe(202)
      expect((await waitForJob(adminApi, refresh.body.job.id, 180_000)).state).toBe('succeeded')
      const kept = ok(await getOptOut(adminApi, as3.id), 'getOptOut')
      expect(kept.resolution).toMatchObject({ state: 'failed', error: 'asnHttpError', prefixCount: 1, prefixes: ['203.0.113.224/27'] })
      const withKept = await waitForBlocklist(adminApi, 'the kept prefix compiled', (blocklist) => v4(blocklist).includes('203.0.113.224/27'), {
        prefixes: true,
      })
      expect(withKept.refreshedAt).toMatch(ISO)
      // Resolving the same addresses again changes nothing: changedAt stays.
      expect(ok(await getOptOut(adminApi, domain.id), 'getOptOut').resolution!.changedAt).toBe(resolvedDomain.resolution!.changedAt)

      // DNS-only: the domain's addresses leave the list, the name stays refused; a smaller list keeps requiredRevision.
      const required = withKept.requiredRevision
      ok(await updateOptOut(adminApi, domain.id, { blockAddresses: false }), 'updateOptOut')
      const dnsOnly = await waitForBlocklist(adminApi, "the domain's addresses removed", (blocklist) => !v4(blocklist).includes('198.51.100.77/32'), {
        prefixes: true,
      })
      expect(dnsOnly.prefixes!.domains).toContain(DOMAIN)
      expect(dnsOnly.revision).toBeGreaterThan(withKept.revision)
      expect(dnsOnly.requiredRevision).toBe(required)

      // With only the domain left nothing is required any more (DNS refusal never gates).
      for (const optOut of [as1, as2, as3]) expect((await deleteOptOut(adminApi, optOut.id)).status).toBe(204)
      const domainsOnly = await waitForBlocklist(adminApi, 'only the domain left', (blocklist) => v4(blocklist).length === 0 && v6(blocklist).length === 0, {
        prefixes: true,
      })
      expect(domainsOnly.requiredRevision).toBeNull()
      expect(domainsOnly.empty).toBe(false)
      expect(domainsOnly.prefixes!.domains).toContain(DOMAIN)
    })
  },
)

test(
  'approving every target of a request blocks its addresses; an AS number in it needs confirm: true',
  { tag: ['@OPTOUT-002'] },
  async ({ adminApi, optOuts }) => {
    await withAddressCoverage(optOuts, async () => {
      const ip = docIpv4()
      const cidr = '203.0.113.208/29'
      const id = await submitOptOutRequest(optOuts, [ip, cidr, 'AS64496'], { name: 'Network operations' })
      const request = await waitForPreviews(adminApi, id)
      const previews = Object.fromEntries(request.targets.map((target) => [target.value, target.preview!]))
      expect(previews[ip]).toMatchObject({ ipv4Addresses: 1, error: null })
      expect(previews[cidr]).toMatchObject({ ipv4Addresses: 8, error: null })
      expect(previews.AS64496).toMatchObject({ prefixCount: 2, ipv4Addresses: 128, masterHost: null, error: null })
      // A preview stores counts, never the announced prefixes (nor the internal count of short IPv6 prefixes).
      for (const key of ['prefixes', 'shortIpv6Prefixes']) expect(previews.AS64496, key).not.toHaveProperty(key)

      // The selection adds 9 IPv4 addresses of its own and an AS number: confirm first.
      expect(errorOf(await approveOptOutRequest(adminApi, id), 422, 'confirmationRequired').details).toEqual({ ipv4Addresses: 9, ipv6Prefixes: 0, asns: 1 })
      const approved = ok(await approveOptOutRequest(adminApi, id, { confirm: true, note: 'all of it' }), 'approveOptOutRequest')
      optOuts.approved(approved)
      expect(approved).toMatchObject({ state: 'approved', note: 'all of it' })
      const created: OptOut[] = await Promise.all(approved.optOutIds.map(async (optOutId) => ok(await getOptOut(adminApi, optOutId), 'getOptOut')))
      expect(created.map((optOut) => [optOut.kind, optOut.value]).sort()).toEqual(
        [
          ['asn', 'AS64496'],
          ['cidr', cidr],
          ['ip', ip],
        ].sort(),
      )
      for (const optOut of created) expect(optOut).toMatchObject({ optOutRequestId: id, optOutRequestState: 'approved' })
      expect(approved.optOuts.map((optOut) => [optOut.kind, optOut.value]).sort()).toEqual(created.map((optOut) => [optOut.kind, optOut.value]).sort())
      const compiled = await waitForBlocklist(
        adminApi,
        'the approved targets compiled',
        (blocklist) => [`${ip}/32`, cidr, ANNOUNCED.AS64496[0]].every((prefix) => v4(blocklist).includes(prefix)),
        { prefixes: true },
      )
      expect(compiled.requiredRevision).toBe(compiled.revision)
    })
  },
)

test(
  'an import with confirm: true adds addresses, ranges and an AS number like creates; its export imports back unchanged without a confirmation',
  { tag: ['@OPTOUT-012', '@OPTOUT-010', '@OPTOUT-011'] },
  async ({ adminApi, optOuts }) => {
    await withAddressCoverage(optOuts, async () => {
      const start = await blocklistOf(adminApi)
      const ip = docIpv4()
      const cidr = '203.0.113.216/29'
      const body = { optOuts: [{ value: ip, note: 'imported' }, { value: '203.0.113.217/29' }, { value: 'as64497' }] }

      // New addresses (9 IPv4) and an AS number: confirm first; nothing is written before.
      expect(errorOf(await importOptOuts(adminApi, body), 422, 'confirmationRequired').details).toEqual({ ipv4Addresses: 9, ipv6Prefixes: 0, asns: 1 })
      const result = await mustImportOptOuts(adminApi, optOuts, { ...body, confirm: true })
      expect(result).toMatchObject({ created: 3, updated: 0, unchanged: 0 })
      expect(result.items.map((item) => [item.kind, item.value, item.outcome])).toEqual([
        ['ip', ip, 'created'],
        ['cidr', cidr, 'created'],
        ['asn', 'AS64497', 'created'],
      ])
      const asn = ok(await getOptOut(adminApi, result.items[2]!.id), 'getOptOut')
      expect(asn).toMatchObject({ kind: 'asn', blockAddresses: true, note: null, resolution: { state: expect.any(String) } })

      // Compiled like created opt-outs: the addresses, the range and the AS number's prefix; requiredRevision advances.
      const compiled = await waitForBlocklist(
        adminApi,
        'the imported targets compiled',
        (blocklist) => [`${ip}/32`, cidr, ...ANNOUNCED.AS64497].every((prefix) => v4(blocklist).includes(prefix)),
        { prefixes: true },
      )
      expect(compiled.revision).toBeGreaterThan(start.revision)
      expect(compiled.requiredRevision).toBe(compiled.revision)

      // The export lists them; imported again (on this master) nothing is new, so nothing needs a confirmation.
      const mine = ok(await exportOptOuts(adminApi), 'exportOptOuts').optOuts.filter((entry) => [ip, cidr, 'AS64497'].includes(entry.value))
      expect(mine.map((entry) => [entry.kind, entry.value, entry.blockAddresses, entry.note])).toEqual([
        ['asn', 'AS64497', true, null],
        ['cidr', cidr, true, null],
        ['ip', ip, true, 'imported'],
      ])
      const again = ok(await importOptOuts(adminApi, { optOuts: mine }), 'importOptOuts')
      expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 3 })
      expect(again.items.map((item) => item.id).sort()).toEqual(result.items.map((item) => item.id).sort())
    })
  },
)
