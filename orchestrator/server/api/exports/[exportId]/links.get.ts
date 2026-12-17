defineRouteMeta({
  openAPI: {
    tags: ['exports'],
    operationId: 'getExportLinks',
    summary: 'Get the download links of a parquet export',
    description:
      'Returns your export link and copyable wget, aria2c, verify, DuckDB and scantor commands of a ready parquet export. The link is a secret bound to you: anyone holding it can download the export and every file it lists until the export expires, its links are revoked or you lose access to its scan. Links always use the public URL and do not work through the tunnel URL.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [{ name: 'exportId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    responses: {
      200: { description: 'Your export links', content: { 'application/json': { schema: { $ref: '#/components/schemas/ExportLinks' } } } },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such export', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'invalidState: not a parquet export, not ready or expired (details.format, details.state)',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
    $global: {
      components: {
        schemas: {
          ExportLinks: {
            type: 'object',
            description:
              'The export links of a ready parquet export, bound to the caller (docs/api.md §9). base and every command that embeds it are a secret: they download the export and every file it lists. Download lists hold paths relative to base and no secret.',
            required: [
              'exportId',
              'base',
              'index',
              'indexAria2',
              'manifest',
              'sums',
              'expiresAt',
              'cutDirs',
              'directory',
              'filesOrigin',
              'parts',
              'files',
              'commands',
            ],
            properties: {
              exportId: { type: 'string', format: 'uuid' },
              base: { type: 'string', description: 'The export link: <public URL>/dl/<exportId>/sdl_…/, a secret bound to you.' },
              index: {
                type: 'string',
                description: 'base + o/index.txt: the export manifest, SHA256SUMS, the tables and the download lists, one path relative to base per line.',
              },
              indexAria2: { type: 'string', description: 'base + o/index.aria2: the same objects as an aria2c input file.' },
              manifest: {
                type: 'object',
                description: 'The export manifest (manifest.json).',
                required: ['path', 'bytes', 'sha256'],
                properties: { path: { type: 'string' }, bytes: { type: 'integer', minimum: 0 }, sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } },
              },
              sums: {
                type: 'object',
                description: 'SHA256SUMS, the trust anchor: the SHA-256 of every other object of the export.',
                required: ['path', 'bytes', 'sha256'],
                properties: { path: { type: 'string' }, bytes: { type: 'integer', minimum: 0 }, sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } },
              },
              expiresAt: { type: 'string', format: 'date-time', description: 'When the export expires (its links end then).' },
              cutDirs: { type: 'integer', const: 4, description: 'wget --cut-dirs for dl/<exportId>/<token>/<seal>.' },
              directory: { type: 'string', description: 'The local directory of the commands: scantor-export-<first 8 characters of exportId>.' },
              filesOrigin: { type: 'string', description: 'The origin of the S3 public URL, where every link redirects to (clients may pin it).' },
              parts: { type: 'integer', minimum: 0 },
              files: {
                type: 'object',
                description: 'The scan files the download lists name: their number and total size.',
                required: ['listed', 'bytes'],
                properties: { listed: { type: 'integer', minimum: 0 }, bytes: { type: 'integer', minimum: 0 } },
              },
              commands: {
                type: 'object',
                description: 'Copyable shell commands; all but cli embed base.',
                required: ['wgetTables', 'wget', 'aria2c', 'cli', 'verify', 'verifyTables', 'duckdb'],
                properties: {
                  wgetTables: { type: 'string', description: 'wget: the tables, the export manifest and the download lists.' },
                  wget: { type: 'string', description: 'wget: the tables and every listed file, one line.' },
                  aria2c: { type: 'string', description: 'aria2c: the tables and every listed file, parallel downloads.' },
                  cli: { type: 'string', description: 'scantor exports download <exportId> --files (no secret).' },
                  verify: {
                    type: 'string',
                    description: 'sha256sum -c of SHA256SUMS and, when a listed file has a checksum, of the download lists of the files.',
                  },
                  verifyTables: {
                    type: 'string',
                    description: 'sha256sum -c of SHA256SUMS alone: the tables, the export manifest and the download lists (a download of wgetTables).',
                  },
                  duckdb: { type: 'string', description: 'A first DuckDB query of the analyses table.' },
                },
              },
            },
          },
        },
      },
    },
  },
})

import { defineEventHandler } from 'h3'
import { exportIdParams } from '#shared/schemas/analyses'
import { issueExportLinks } from '../../../services/exports/links'
import { EXPORT_REPRESENTATION_PROJECTION } from '../../../services/exports/service'
import { loadOwned, requireUser } from '../../../utils/authz'
import { useCollections } from '../../../utils/mongo'
import { validateParams } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { exportId } = validateParams(event, exportIdParams)
  const doc = await loadOwned(useCollections().exports, exportId.toLowerCase(), principal, {
    what: 'export',
    projection: EXPORT_REPRESENTATION_PROJECTION,
  })
  return issueExportLinks(doc, principal.user.id, { adminPower: principal.isAdmin, requestId: event.context.requestId as string | undefined })
})
