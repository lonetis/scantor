defineRouteMeta({
  openAPI: {
    tags: ['exports'],
    operationId: 'listExports',
    summary: 'List exports',
    description:
      'Lists the background exports of the scans of your spaces (your personal space and your groups; admins: every export), newest first, optionally of one scan (scanId). An export lives in its scan’s space and follows it when the scan moves. Narrow to one space with group (a group id or name), userId (a personal space; others than your own need an admin) or mine=true; at most one of them. Each export shows its format, filter, fields, state (queued, running, ready, failed), row and byte counts and expiry; ready jsonl and csv exports carry a presigned download link valid 10 minutes, parquet exports their parquet summary (export links come only from getExportLinks). Page with cursor and limit.',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [
      { name: 'scanId', in: 'query', required: false, schema: { type: 'string', format: 'uuid' } },
      {
        name: 'group',
        in: 'query',
        required: false,
        description: 'Only the exports of this group space (group id or name)',
        schema: { type: 'string', maxLength: 64 },
      },
      {
        name: 'userId',
        in: 'query',
        required: false,
        description: 'Only the exports of this user’s personal space (others than your own: admins only)',
        schema: { type: 'string', format: 'uuid' },
      },
      {
        name: 'mine',
        in: 'query',
        required: false,
        description: 'Only the exports of your personal space and your groups (for admins)',
        schema: { type: 'boolean' },
      },
      { name: 'cursor', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
    ],
    responses: {
      200: {
        description: 'A page of exports',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['items', 'nextCursor'],
              properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Export' } }, nextCursor: { type: ['string', 'null'] } },
            },
          },
        },
      },
      400: {
        description: 'Invalid query or more than one of group, userId and mine',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'userId of another user without admin power', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'A group you are not a member of', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    $global: {
      components: {
        schemas: {
          Export: {
            type: 'object',
            description:
              'A background export of the analyses of one scan (docs/data-model.md §4.14): one jsonl or csv file, or a parquet export (export tables in parts, an export manifest and download lists). It never carries an export link.',
            required: [
              'id',
              'userId',
              'groupId',
              'group',
              'ownerId',
              'scanId',
              'format',
              'filter',
              'fields',
              'afterSeq',
              'state',
              'bytes',
              'rows',
              'error',
              'jobId',
              'createdAt',
              'finishedAt',
              'updatedAt',
              'expiresAt',
            ],
            properties: {
              id: { type: 'string', format: 'uuid' },
              userId: { type: 'string', description: 'The creator: the user who requested the export.' },
              groupId: { type: ['string', 'null'], format: 'uuid', description: 'The group space of the export’s scan; null for a personal space.' },
              group: { anyOf: [{ $ref: '#/components/schemas/GroupRef' }, { type: 'null' }] },
              ownerId: { type: ['string', 'null'], format: 'uuid', description: 'The user whose personal space holds the export; null for a group space.' },
              scanId: { type: 'string', format: 'uuid' },
              format: { type: 'string', enum: ['jsonl', 'csv', 'parquet'] },
              filter: { type: 'object', additionalProperties: true },
              fields: { type: ['array', 'null'], items: { type: 'string' }, description: 'jsonl and csv only; always null for parquet' },
              afterSeq: { type: ['integer', 'null'] },
              state: { type: 'string', enum: ['queued', 'running', 'ready', 'failed'] },
              bytes: {
                type: 'integer',
                minimum: 0,
                description: 'parquet: the bytes of the export’s own objects so far (tables, lists, then the export manifest and index lists)',
              },
              rows: { type: 'integer', minimum: 0, description: 'parquet: the analyses rows written so far' },
              error: {
                type: ['object', 'null'],
                required: ['code', 'message'],
                properties: { code: { type: 'string' }, message: { type: 'string' } },
              },
              jobId: { type: 'string' },
              download: {
                type: 'object',
                description: 'jsonl and csv, present when ready: a presigned GET (attachment) valid 10 minutes.',
                required: ['url', 'expiresAt'],
                properties: { url: { type: 'string' }, expiresAt: { type: 'string', format: 'date-time' } },
              },
              parquet: { $ref: '#/components/schemas/ParquetExportSummary' },
              createdAt: { type: 'string', format: 'date-time' },
              finishedAt: { type: ['string', 'null'], format: 'date-time' },
              updatedAt: { type: 'string', format: 'date-time' },
              expiresAt: { type: 'string', format: 'date-time' },
            },
          },
          ParquetExportSummary: {
            type: 'object',
            description:
              'Present on every parquet export (docs/api.md §2): its progress, tables and files and, when ready, its export manifest. It holds no export link and no text of the task.',
            required: ['parts', 'untilSeq', 'progress', 'tables', 'files', 'lists', 'schemaSource', 'columns', 'complete', 'manifest'],
            properties: {
              parts: { type: 'integer', minimum: 0, description: 'Parts written so far (one file of each table plus its download lists)' },
              untilSeq: {
                type: ['integer', 'null'],
                description:
                  'The highest seq of the scan when the export first started, the end of what it reads; null before that start, -1 when the scan had no analyses',
              },
              progress: {
                type: ['object', 'null'],
                description: 'The seqs covered of the range the export reads (after afterSeq up to untilSeq); null before the first start',
                required: ['done', 'total'],
                properties: { done: { type: 'integer', minimum: 0 }, total: { type: 'integer', minimum: 0 } },
              },
              tables: {
                type: 'object',
                description: 'Rows and bytes of the analyses and files export tables so far',
                required: ['analyses', 'files'],
                properties: {
                  analyses: {
                    type: 'object',
                    required: ['rows', 'bytes'],
                    properties: { rows: { type: 'integer', minimum: 0 }, bytes: { type: 'integer', minimum: 0 } },
                  },
                  files: {
                    type: 'object',
                    required: ['rows', 'bytes'],
                    properties: { rows: { type: 'integer', minimum: 0 }, bytes: { type: 'integer', minimum: 0 } },
                  },
                },
              },
              files: {
                type: 'object',
                description:
                  'The files of the exported analyses: count and bytes of the scan’s files (linked, never copied); listed: in the download lists; listedBytes: the bytes of the listed files (what the download lists fetch); unlisted: entries that name no file stored for their analysis (no path, no list line)',
                required: ['count', 'bytes', 'listed', 'listedBytes', 'unlisted'],
                properties: {
                  count: { type: 'integer', minimum: 0 },
                  bytes: { type: 'integer', minimum: 0 },
                  listed: { type: 'integer', minimum: 0 },
                  listedBytes: { type: 'integer', minimum: 0 },
                  unlisted: { type: 'integer', minimum: 0 },
                },
              },
              lists: {
                type: 'object',
                description: 'Bytes of the download lists so far',
                required: ['bytes'],
                properties: { bytes: { type: 'integer', minimum: 0 } },
              },
              schemaSource: {
                type: ['string', 'null'],
                enum: ['revision', 'none', null],
                description: 'Where the column types come from: the revision’s schemas, or none (the revision was gone at the first start); null before it',
              },
              columns: {
                type: ['object', 'null'],
                description:
                  'typed: config and result columns typed from the schemas (with a JSON overflow column); json: one JSON column. Null before the first part',
                required: ['config', 'result'],
                properties: { config: { type: 'string', enum: ['typed', 'json'] }, result: { type: 'string', enum: ['typed', 'json'] } },
              },
              complete: {
                type: ['boolean', 'null'],
                description: 'Set when ready: true when the export holds every analysis of a scan that had ended at its first start, without gaps',
              },
              manifest: {
                type: ['object', 'null'],
                description: 'Ready only: the export manifest (manifest.json), its size and SHA-256, and a presigned GET (attachment) valid 10 minutes',
                required: ['bytes', 'sha256', 'download'],
                properties: {
                  bytes: { type: 'integer', minimum: 0 },
                  sha256: { type: 'string' },
                  download: {
                    type: 'object',
                    required: ['url', 'expiresAt'],
                    properties: { url: { type: 'string' }, expiresAt: { type: 'string', format: 'date-time' } },
                  },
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
import { listExportsQuery } from '#shared/schemas/analyses'
import { listExports } from '../../services/exports/service'
import { accessFilter, requireUser } from '../../utils/authz'
import { validateQuery } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const query = validateQuery(event, listExportsQuery)
  const access = await accessFilter(principal, { group: query.group, userId: query.userId, mine: query.mine })
  return listExports(access, query.scanId, { limit: query.limit, cursor: query.cursor })
})
