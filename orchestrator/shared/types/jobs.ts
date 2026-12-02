import type { JobKind, JobState, JobSubjectKind } from '../utils/enums'
import type { IsoDate } from './common'
import type { SpaceFields } from './groups'

// Job representation (docs/api.md §4.16; docs/data-model.md §4.12). `JobRef` lives in ./common. A job lives in its
// subject's space (`groupId`/`group`, or `ownerId` for a personal space; all null for system jobs); `userId` is the
// user whose action created it (null for system jobs).

export interface Job extends SpaceFields {
  id: string
  kind: JobKind
  /** the creator: the user whose action created the job (null for system jobs) */
  userId: string | null
  subject: { kind: JobSubjectKind; id: string }
  state: JobState
  progress: { done: number; total: number | null }
  attempts: number
  error: { code: string; message: string } | null
  createdAt: IsoDate
  startedAt: IsoDate | null
  finishedAt: IsoDate | null
}
