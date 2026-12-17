defineRouteMeta({
  openAPI: {
    tags: ['exports'],
    operationId: 'exportScan',
    summary: 'Export the analyses of a scan',
    description:
      'Starts a background export of the analyses of one scan: format jsonl (one downloadable file, one masked analysis document per line, or only the given fields), csv (one downloadable file, columns = fields, default id, seq, status, attempt, round, error.type, error.message, timings.durationMs, config, result; nested values JSON-encoded) or parquet. parquet writes typed Parquet tables of the analyses and of their files, an export manifest and download lists, always with every column (fields is refused); its export links come from getExportLinks (web UI or CLI), not from MCP. Agents read jsonl. A scan holds at most SCANTOR_EXPORT_PARQUET_MAX_PER_SCAN queued, running or ready parquet exports (409 exportLimitReached; delete one first). Narrow it with filter (the same MongoDB filter rules as queryAnalyses, for example {"status": "succeeded"}) and afterSeq. Returns 201 with the export in state queued; it becomes running, then ready (jsonl and csv: download.url is a presigned link valid 10 minutes, call getExport for a fresh one; parquet: the parquet summary with parquet.manifest) or failed. With wait (seconds) the call returns once the export is ready or failed (header Scantor-Wait: settled|timeout). Exports expire after the retention period.',
    'x-scantor-scope': 'owner',
    'x-mcp': true,
    parameters: [
      { name: 'scanId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
      {
        name: 'wait',
        in: 'query',
        required: false,
        description: 'Seconds to wait for the export to be ready or failed (0–120).',
        schema: { type: 'integer', minimum: 0, maximum: 120, default: 0 },
      },
    ],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['format'],
            additionalProperties: false,
            properties: {
              format: { type: 'string', enum: ['jsonl', 'csv', 'parquet'] },
              filter: { type: 'object', additionalProperties: true, description: 'MongoDB filter over the scan\'s analyses (queryAnalyses rules); omit for all' },
              fields: {
                type: 'array',
                minItems: 1,
                maxItems: 64,
                items: { type: 'string', maxLength: 256 },
                description:
                  'jsonl and csv only (400 with parquet): dot paths of the Analysis representation to include, for example ["seq", "status", "result.title"]',
              },
              afterSeq: { type: 'integer', maximum: 9007199254740991, description: 'Only analyses with a larger seq (-1 or more)' },
            },
          },
        },
      },
    },
    responses: {
      201: { description: 'The export', content: { 'application/json': { schema: { $ref: '#/components/schemas/Export' } } } },
      400: {
        description: 'Invalid or rejected filter, or fields with format parquet',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such scan', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      409: {
        description: 'The scan is being deleted (invalidState), or it already has the most parquet exports (exportLimitReached)',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      429: { description: 'Too many concurrent waits', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler, setResponseStatus } from 'h3'
import { exportScanBody, exportScanQuery, scanResultsParams } from '#shared/schemas/analyses'
import { createExport, exportSettled, loadExportForWait, toApiExport } from '../../../services/exports/service'
import { loadOwnedScan, requireUser } from '../../../utils/authz'
import { useConfig } from '../../../utils/config'
import { useCollections } from '../../../utils/mongo'
import { loadWithWait } from '../../../utils/wait'
import { validateBody, validateParams, validateQuery } from '../../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { scanId } = validateParams(event, scanResultsParams)
  const { wait } = validateQuery(event, exportScanQuery)
  const scan = await loadOwnedScan(principal, scanId)
  const body = await validateBody(event, exportScanBody)
  const created = await createExport(scan, body, useConfig(), principal.user.id)
  const doc = await loadWithWait(event, {
    waitSeconds: wait,
    userId: principal.user.id,
    load: () => loadExportForWait(created),
    settled: exportSettled,
    watch: { collection: useCollections().exports as never, id: created._id },
  })
  setResponseStatus(event, 201)
  return toApiExport(doc)
})
