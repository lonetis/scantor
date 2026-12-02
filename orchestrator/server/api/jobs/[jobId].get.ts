defineRouteMeta({
  openAPI: {
    tags: ['jobs'],
    operationId: 'getJob',
    summary: 'Get a background job',
    description:
      'Returns one background job of your spaces (for example the scanDelete or scanRetryFailed job returned with 202 by deleteScan and retryFailedAnalyses): state, progress {done, total}, attempts and the error of a failed job. A job lives in its subject’s space, so every member of a group sees the jobs of the group’s resources; 404 for a job of another space and, except for admins, for system jobs. With wait (seconds) the call returns once the job succeeded, failed or was cancelled (header Scantor-Wait: settled|timeout).',
    'x-scantor-scope': 'owner',
    'x-mcp': false,
    parameters: [
      { name: 'jobId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
      {
        name: 'wait',
        in: 'query',
        required: false,
        description: 'Seconds to wait for the job to finish (0–120).',
        schema: { type: 'integer', minimum: 0, maximum: 120, default: 0 },
      },
    ],
    responses: {
      200: { description: 'The job', content: { 'application/json': { schema: { $ref: '#/components/schemas/Job' } } } },
      401: { description: 'Not authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      404: { description: 'No such job', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      429: { description: 'Too many concurrent waits', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  },
})

import { defineEventHandler } from 'h3'
import { getJobQuery, jobIdParams } from '#shared/schemas/analyses'
import { TERMINAL_JOB_STATES } from '#shared/utils/enums'
import { toApiJobs } from '../../services/jobs/mappers'
import { loadOwned, requireUser } from '../../utils/authz'
import { useCollections } from '../../utils/mongo'
import { loadWithWait } from '../../utils/wait'
import { validateParams, validateQuery } from '../../utils/zod'

export default defineEventHandler(async (event) => {
  const principal = requireUser(event)
  const { jobId } = validateParams(event, jobIdParams)
  const { wait } = validateQuery(event, getJobQuery)
  const { jobs } = useCollections()
  const id = jobId.toLowerCase()
  // A job of an accessible space (docs/api.md §1.3); system jobs (spaceId null) never match a user's spaces, so only
  // admins see them. The memberships are the request's own, so a wait may outlast a removal (docs/auth.md §5.5).
  const load = () => loadOwned(jobs, id, principal, { what: 'job' })
  const job = await loadWithWait(event, {
    waitSeconds: wait,
    userId: principal.user.id,
    load,
    settled: (current) => (TERMINAL_JOB_STATES as readonly string[]).includes(current.state),
    watch: { collection: jobs as never, id },
  })
  return (await toApiJobs([job]))[0]!
})
