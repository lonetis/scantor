defineRouteMeta({
  openAPI: {
    tags: ['opt-outs'],
    operationId: 'importOptOuts',
    summary: 'Import opt-outs',
    description:
      'Admin only. Adds up to 10000 targets to the opt-out list of this master at once, for example the optOuts of an exportOptOuts file as they are, or targets read one per line. Every value is parsed like createOptOut’s target (a given kind must match the parsed one) and the import is validated as a whole: one refused entry, a target that covers a host of this master or a list beyond 67108864 IPv4 addresses, 16 IPv6 prefixes shorter than /32 or the domain caps answers 400 validationFailed (issues at optOuts.<i>.value or .kind, at most 100, details.issueCount counts all) and nothing is written. Entries with the same target merge (address blocking if one asks for it, the first note). An import only adds: a new target is created (blockAddresses defaults to true for domains, note from the entry), an existing opt-out at most starts blocking addresses or gets the note it lacks, nothing is weakened or deleted; createdAt and updatedAt of an entry are ignored. New AS numbers, more than 65536 new IPv4 addresses or a new IPv6 range shorter than /32 answer 422 confirmationRequired (details.ipv4Addresses, ipv6Prefixes, asns) unless confirm is true. The response counts the outcomes and lists every target with its opt-out id and outcome (created, updated, unchanged) in file order.',
    'x-scantor-scope': 'admin',
    'x-mcp': false,
    'x-admin-only': true,
    'x-destructive': true,
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['optOuts'],
            properties: {
              optOuts: {
                type: 'array',
                minItems: 1,
                maxItems: 10000,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['value'],
                  properties: {
                    value: { type: 'string', maxLength: 300, description: 'an IP address, a CIDR range, a domain or an AS number (AS64500)' },
                    kind: { type: 'string', enum: ['ip', 'cidr', 'domain', 'asn'], description: 'must be the kind the value parses to' },
                    blockAddresses: {
                      type: 'boolean',
                      default: true,
                      description: 'domains: block their resolved addresses too (false = DNS refusal only); ignored for other kinds',
                    },
                    note: { type: ['string', 'null'], minLength: 1, maxLength: 1000 },
                    createdAt: { type: 'string', maxLength: 64, description: 'accepted and ignored (an export entry)' },
                    updatedAt: { type: 'string', maxLength: 64, description: 'accepted and ignored (an export entry)' },
                  },
                },
              },
              confirm: { type: 'boolean', description: 'confirms broad coverage after asking the user (422 confirmationRequired without it)' },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'What the import did', content: { 'application/json': { schema: { $ref: '#/components/schemas/OptOutImportResult' } } } },
      400: {
        description: 'An invalid or refused entry, a master host or a cap; nothing was written',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      401: { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      403: { description: 'Admin required', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      413: { description: 'Body larger than the import allows', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      422: { description: 'confirmationRequired', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { importOptOutsBody, OPT_OUT_IMPORT_MAX_ISSUES } from '#shared/schemas/opt-outs'
import { importOptOuts } from '../../services/opt-outs/transfer'
import { requireAdmin } from '../../utils/authz'
import { validateBody } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireAdmin(event)
  return importOptOuts(principal, await validateBody(event, importOptOutsBody, { maxIssues: OPT_OUT_IMPORT_MAX_ISSUES }))
})
