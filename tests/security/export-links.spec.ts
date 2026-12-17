import { createHash } from 'node:crypto'
import type { Analysis } from '#shared/types/analyses'
import type { Page } from '#shared/types/common'
import type { ExportLinks } from '#shared/types/export-links'
import type { Export } from '#shared/types/exports'
import { EXPORT_LINK_TOKEN_PATTERN } from '#shared/utils/export-paths'
import { ok, type ApiClient } from '../helpers/api-client'
import { dashboardListenerUrl, rawRequest, stackValue, type RawResponse } from '../helpers/api-auth'
import { callJson } from '../helpers/mcp'
import { dlRequest, fetchExportObject, listedFileLines, readParquet, readyParquetExport } from '../helpers/parquet'
import { withSecurityTenants, type SharedTasks } from '../helpers/security-tenants'
import { orchestratorLogLines, waitForOrchestratorLog } from '../helpers/tunnel'
import { expect, test as base, unique } from '../fixtures'

// The tenant fixtures of the security specs (helpers/security-tenants.ts).
const test = withSecurityTenants(base)

// Export links of parquet exports (docs/api.md §9, security.md DL-8…DL-16): `/dl/<exportId>/sdl_<token>/<seal>/<path>`
// verifies every MAC before any database read (a malformed or forged link is 404 `no download at this link`), then
// decides at request time whether the link's user may still read the export (410 exportGone once it was revoked,
// deleted or its user lost access) and answers with an empty 302 to a ten-minute presigned GET or HEAD on the S3
// public URL. Links are secrets bound to their user: they appear in no representation, MCP result, table, export
// manifest, download list or log line. The exports are of the probe task's one-analysis scan with a file of every
// FILE_TYPES entry (shared per worker with downloads.spec.ts).
//
// /dl allows 60 failed requests (404, 410) a minute per client network, and every spec shares the runner's: the tests
// send few of them, the limiter itself is a vitest case (test/services/exports/link-route.test.ts), and a 429 caused by
// another spec is waited out once (dlRequest, helpers/parquet.ts).

const NOT_FOUND = 'no download at this link'
const GONE = 'This download link no longer works. Get a current one with getExportLinks (web UI: Download links).'
const DOWNLOAD_TTL_SECONDS = '600'

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

/** The completed one-analysis scan of the probe task in mode `files` (one file per FILE_TYPES entry). */
const fileTypesScan = (shared: SharedTasks) =>
  shared.completedScan('file-types', async () => ({ revision: (await shared.probe()).revision.ref, taskConfig: { mode: 'files' } }))

interface ErrorEnvelope {
  error: { code: string; message: string; details?: Record<string, unknown> }
}

/** A ready parquet export with the caller's export link and the lines of its `.txt` download lists. */
interface LinkedExport {
  exported: Export
  links: ExportLinks
  /** the link token of `links.base` */
  token: string
  /** the export manifest's list entries */
  lists: { part: number; kind: string; path: string }[]
  /** `<seal>/files/<seq>/<fileId>/<safeName>`, one per listed file */
  fileLines: string[]
}

/** Creates a parquet export of the scan, waits until it is ready and reads its links and download lists. */
async function linkedExport(api: ApiClient, scanId: string): Promise<LinkedExport> {
  const exported = await readyParquetExport(api, scanId)
  const links = ok(await api.call<ExportLinks>('getExportLinks', { path: { exportId: exported.id } }), 'getExportLinks')
  const token = links.base.split('/').at(-2)!
  expect(token).toMatch(EXPORT_LINK_TOKEN_PATTERN)
  const manifest = JSON.parse((await fetchExportObject(links, 'manifest.json')).toString('utf8')) as { lists: LinkedExport['lists'] }
  return { exported, links, token, lists: manifest.lists, fileLines: await listedFileLines(links, manifest.lists) }
}

/** The seal and the file path of a `.txt` download list line. */
function splitLine(line: string): { seal: string; path: string } {
  const slash = line.indexOf('/')
  return { seal: line.slice(0, slash), path: line.slice(slash + 1) }
}

/** Asserts a JSON error envelope (never HTML, never echoing a link token); returns the error. */
function expectError(response: RawResponse, status: number, code: string, label: string): ErrorEnvelope['error'] {
  expect(response.status, `${label}: ${response.text().slice(0, 300)}`).toBe(status)
  expect(String(response.headers['content-type']), label).toMatch(/^application\/json/)
  expect(response.text(), `${label}: the answer echoes no link token`).not.toContain('sdl_')
  const { error } = response.json<ErrorEnvelope>()
  expect(error.code, label).toBe(code)
  return error
}

function expectNotFound(response: RawResponse, label: string): void {
  expect(expectError(response, 404, 'notFound', label).message, label).toBe(NOT_FOUND)
}

function expectGone(response: RawResponse, label: string): void {
  expect(expectError(response, 410, 'exportGone', label).message, label).toBe(GONE)
}

/** `text` with the character at `index` replaced by another base64url character. */
function flipped(text: string, index: number): string {
  return `${text.slice(0, index)}${text[index] === 'A' ? 'B' : 'A'}${text.slice(index + 1)}`
}

/** A link token with another user id in its payload (user id ‖ link epoch ‖ MAC) and the original MAC. */
function withUserId(token: string, userId: string): string {
  const payload = Buffer.from(token.slice('sdl_'.length), 'base64url')
  Buffer.from(userId.replaceAll('-', ''), 'hex').copy(payload, 0)
  return `sdl_${payload.toString('base64url')}`
}

test.describe('export links', () => {
  test(
    'a link answers 302 with an empty body to a ten-minute presigned GET or HEAD on the S3 public URL, without any cookie',
    { tag: ['@SEC-032'] },
    async ({ api, shared }) => {
      const scan = await fileTypesScan(shared)
      const { links, fileLines } = await linkedExport(api, scan.id)
      const s3Origin = new URL(stackValue('SCANTOR_S3_PUBLIC_URL')).origin
      expect(links.filesOrigin).toBe(s3Origin)
      const [analysis] = ok(await api.call<{ items: Analysis[] }>('listAnalyses', { path: { scanId: scan.id } }), 'listAnalyses').items
      expect(fileLines).toHaveLength(analysis!.files.length)
      const { path: filePath } = splitLine(fileLines[0]!)
      const file = analysis!.files.find((candidate) => filePath.startsWith(`files/0/${candidate.id}/`))!

      const targets = [
        { line: 'o/manifest.json', name: 'manifest.json', bytes: links.manifest.bytes, sha256: links.manifest.sha256 },
        { line: fileLines[0]!, name: filePath.split('/').at(-1)!, bytes: file.size, sha256: file.sha256 },
      ]
      for (const { line, name, bytes, sha256: expected } of targets) {
        const redirect = await dlRequest(`${links.base}${line}`)
        expect(redirect.status, `${line}: ${redirect.text().slice(0, 300)}`).toBe(302)
        expect(redirect.body.length, line).toBe(0)
        expect(String(redirect.headers['content-type'] ?? ''), line).not.toMatch(/html/)
        expect(redirect.headers['cache-control'], line).toBe('no-store')
        expect(redirect.headers['referrer-policy'], line).toBe('no-referrer')
        expect(redirect.headers['set-cookie'], line).toBeUndefined()
        const location = new URL(String(redirect.headers.location))
        expect(location.origin, line).toBe(s3Origin)
        expect(location.searchParams.get('X-Amz-Expires'), line).toBe(DOWNLOAD_TTL_SECONDS)
        expect(location.searchParams.get('X-Amz-Signature'), line).toMatch(/^[0-9a-f]{64}$/)
        expect(location.searchParams.get('response-content-type'), line).toBe('application/octet-stream')
        expect(location.searchParams.get('response-content-disposition'), line).toMatch(/^attachment; filename="/)
        expect(location.href, line).not.toContain('sdl_')
        const object = await rawRequest(location.href)
        expect(object.status, `${line}: ${object.text().slice(0, 300)}`).toBe(200)
        expect(object.headers['content-type'], line).toBe('application/octet-stream')
        expect(String(object.headers['content-disposition']), line).toMatch(
          new RegExp(`^attachment; filename="${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
        )
        expect([object.body.length, sha256(object.body)], line).toEqual([bytes, expected])

        // HEAD gets a presigned HEAD without response overrides: S3 answers it, and the URL is no GET.
        const head = await dlRequest(`${links.base}${line}`, { method: 'HEAD' })
        expect(head.status, line).toBe(302)
        expect(head.body.length, line).toBe(0)
        expect(head.headers['cache-control'], line).toBe('no-store')
        const headLocation = new URL(String(head.headers.location))
        expect(headLocation.origin, line).toBe(s3Origin)
        expect(headLocation.searchParams.get('X-Amz-Expires'), line).toBe(DOWNLOAD_TTL_SECONDS)
        expect(headLocation.searchParams.has('response-content-type'), line).toBe(false)
        expect(headLocation.searchParams.has('response-content-disposition'), line).toBe(false)
        const headed = await rawRequest(headLocation.href, { method: 'HEAD' })
        expect(headed.status, `HEAD ${line}`).toBe(200)
        expect(Number(headed.headers['content-length']), `HEAD ${line}`).toBe(bytes)
        expect((await rawRequest(headLocation.href)).status, `GET with the HEAD signature of ${line}`).toBe(403)
      }
    },
  )

  test(
    'malformed paths, forged link tokens and file seals and encoded paths are 404; dot segments 400; other methods 405; never HTML',
    { tag: ['@SEC-032'] },
    async ({ env, api, otherUser, shared }) => {
      const scanId = (await fileTypesScan(shared)).id
      const [first, second] = await Promise.all([linkedExport(api, scanId), linkedExport(api, scanId)])
      const id = first.exported.id
      const prefix = `/dl/${id}/${first.token}/`
      const { seal, path } = splitLine(first.fileLines[0]!)
      const { path: otherPath } = splitLine(first.fileLines[1]!)
      // Both exports list the same files of the same scan; their seals differ, since a seal binds the export.
      const foreign = second.fileLines.map(splitLine).find((line) => line.path === path)!
      expect(foreign.seal).not.toBe(seal)
      expect(second.token).not.toBe(first.token)

      // Controls: the well-formed links of both exports answer.
      for (const control of [`${prefix}o/manifest.json`, `${prefix}${seal}/${path}`, `/dl/${second.exported.id}/${second.token}/${foreign.seal}/${path}`]) {
        expect((await dlRequest(`${env.publicUrl}${control}`)).status, control).toBe(302)
      }

      const forged: [string, string][] = [
        ['the name of the schema snapshot, which is never served', `${prefix}o/source-00000000.json`],
        ['a link without seal and path', prefix],
        ['an export id in upper case', `/dl/${id.toUpperCase()}/${first.token}/o/manifest.json`],
        ['a tampered link token', `/dl/${id}/${flipped(first.token, first.token.length - 1)}/o/manifest.json`],
        ['a link token whose user id was swapped', `/dl/${id}/${withUserId(first.token, otherUser.id)}/o/manifest.json`],
        ['the link token of another export', `/dl/${id}/${second.token}/o/manifest.json`],
        ['a tampered file seal', `${prefix}${flipped(seal, 30)}/${path}`],
        ['the file seal of another export', `${prefix}${foreign.seal}/${path}`],
        ['the file seal of another file', `${prefix}${seal}/${otherPath}`],
      ]
      for (const [label, forgedPath] of forged) expectNotFound(await dlRequest(`${env.publicUrl}${forgedPath}`), label)

      // Spellings a URL parser rewrites, straight to the dashboard listener so that no proxy normalises them first: a
      // percent-encoded character reaches /dl and matches no path; a dot segment (also encoded) never reaches it.
      const direct = (rawPath: string) => dlRequest(dashboardListenerUrl(), { path: rawPath, headers: { Host: env.domain } })
      expectNotFound(await direct(`${prefix}o/%6Danifest.json`), 'a percent-encoded object path')
      for (const dotted of [`${prefix}o/../SHA256SUMS`, `${prefix}o/%2e%2e/SHA256SUMS`, `${prefix}${seal}/${path}/..`, `${prefix}${seal}/./${path}`]) {
        expectError(await direct(dotted), 400, 'badRequest', dotted)
      }

      // Only GET and HEAD: every other method is 405 with Allow, before the link is looked at.
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const refused = await dlRequest(`${env.publicUrl}${prefix}o/manifest.json`, { method })
        expectError(refused, 405, 'methodNotAllowed', method)
        expect(refused.headers.allow, method).toBe('GET, HEAD')
      }
    },
  )

  test(
    'export links appear in no representation, MCP result, table, export manifest, download list or log line',
    { tag: ['@SEC-033'] },
    async ({ api, user, mcpKey, shared }) => {
      test.setTimeout(240_000)
      const since = new Date()
      const scanId = (await fileTypesScan(shared)).id
      const { exported, links, token, lists, fileLines } = await linkedExport(api, scanId)

      // Representations and MCP results: the export's summary names the export manifest's presigned URL, never a link.
      const views: unknown[] = [
        ok(await api.call<Export>('getExport', { path: { exportId: exported.id } }), 'getExport'),
        ok(await api.call<Page<Export>>('listExports', { query: { scanId } }), 'listExports'),
        await callJson(mcpKey, 'get_export', { exportId: exported.id }),
        await callJson(mcpKey, 'export_scan', { scanId, format: 'parquet', wait: 50 }),
      ]
      // The export's own objects: the export manifest, SHA256SUMS, the index lists, the download lists and the tables.
      const manifest = JSON.parse((await fetchExportObject(links, 'manifest.json')).toString('utf8')) as {
        tables: Record<'analyses' | 'files', { parts: { path: string }[] }>
      }
      expect(fileLines.length).toBeGreaterThan(0)
      for (const path of ['manifest.json', 'SHA256SUMS', 'index.txt', 'index.aria2', ...lists.map((list) => list.path)]) {
        views.push((await fetchExportObject(links, path)).toString('utf8'))
      }
      for (const part of [...manifest.tables.analyses.parts, ...manifest.tables.files.parts]) {
        views.push(await readParquet(await fetchExportObject(links, part.path), { json: 'text' }))
      }
      for (const view of views) {
        const text = typeof view === 'string' ? view : JSON.stringify(view)
        expect(text).not.toContain(token)
        expect(text).not.toContain('sdl_')
        expect(text).not.toContain('/dl/')
      }

      // An access log line with the link (a 404 is logged at info): the export and the link's user, the token masked.
      const requestId = unique('export-link-log')
      const { seal, path } = splitLine(fileLines[0]!)
      expectNotFound(await dlRequest(`${links.base}${flipped(seal, 30)}/${path}`, { headers: { 'X-Request-Id': requestId } }), 'a tampered file seal')
      const line = await waitForOrchestratorLog(since, (candidate) => candidate.msg === 'request' && candidate.requestId === requestId)
      expect(line).toMatchObject({ status: 404, exportId: exported.id, linkUserId: user.id })
      expect(String(line.path)).toBe(`/dl/${exported.id}/sdl_***/${flipped(seal, 30)}/${path}`)
      const issued = await waitForOrchestratorLog(since, (candidate) => candidate.msg === 'export links issued' && candidate.exportId === exported.id)
      expect(issued).toMatchObject({ scanId, userId: user.id, epoch: 0 })

      // No line the orchestrator wrote meanwhile holds a link token, of this spec or any other.
      const lines = await orchestratorLogLines(since)
      expect(lines.length).toBeGreaterThan(0)
      for (const logged of lines) {
        const text = JSON.stringify(logged)
        expect(text).not.toContain(token)
        expect(text, text.slice(0, 300)).not.toMatch(/sdl_(?!\*\*\*)/)
      }
    },
  )

  test(
    'revoking ends every link of the export at once while new links work, and deleting the export ends them all',
    { tag: ['@RES-025'] },
    async ({ api, shared }) => {
      const scanId = (await fileTypesScan(shared)).id
      const { exported, links } = await linkedExport(api, scanId)
      expect(sha256(await fetchExportObject(links, 'manifest.json'))).toBe(links.manifest.sha256)

      expect((await api.call('revokeExportLinks', { path: { exportId: exported.id } })).status).toBe(204)
      expectGone(await dlRequest(`${links.base}o/manifest.json`), 'a revoked link')
      const renewed = ok(await api.call<ExportLinks>('getExportLinks', { path: { exportId: exported.id } }), 'getExportLinks')
      expect(renewed.base).not.toBe(links.base)
      expect({ ...renewed, base: '', index: '', indexAria2: '', commands: null }).toEqual({ ...links, base: '', index: '', indexAria2: '', commands: null })
      expect(sha256(await fetchExportObject(renewed, 'manifest.json'))).toBe(links.manifest.sha256)
      const manifest = JSON.parse((await fetchExportObject(renewed, 'manifest.json')).toString('utf8')) as { lists: { kind: string; path: string }[] }
      const fileLine = (await fetchExportObject(renewed, manifest.lists.find((list) => list.kind === 'txt')!.path)).toString('utf8').split('\n')[0]!
      expect((await fetchExportObject(renewed, fileLine)).length).toBeGreaterThan(0)

      // A deleted export's links answer 410 once the access decision cached for a few seconds has expired.
      expect((await api.call('deleteExport', { path: { exportId: exported.id } })).status).toBe(204)
      await expect.poll(async () => (await dlRequest(`${renewed.base}o/manifest.json`)).status, { timeout: 20_000, intervals: [1_000] }).toBe(410)
      expectGone(await dlRequest(`${renewed.base}${fileLine}`), 'a file of a deleted export')
    },
  )
})
