import { z } from 'zod'
import { JOB_KINDS, JOB_STATES } from '../utils/enums'
import { pageQueryShape } from './common'
import { spaceListQueryShape, withSpaceSelector } from './groups'

// The list query of the `jobs` tag (docs/api.md §4.16; getJob's schemas live in ./analyses). A job lives in its
// subject's space (docs/data-model.md §4.12); the list takes the space selectors of every spaced list (`group`,
// `userId`, `mine`; at most one of them).

export const listJobsQuery = withSpaceSelector(
  z.strictObject({
    ...pageQueryShape,
    ...spaceListQueryShape,
    kind: z.enum(JOB_KINDS).optional(),
    state: z.enum(JOB_STATES).optional(),
  }),
)
export type ListJobsQuery = z.infer<typeof listJobsQuery>
