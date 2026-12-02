import type { UploadKind } from '../utils/enums'
import type { IsoDate } from './common'
import type { SpaceFields } from './groups'

// Upload representation (docs/api.md §4.9; docs/data-model.md §4.10). An upload lives in a space: `groupId`/`group`
// for a group space, `ownerId` for a personal one; `userId` is its creator.

export interface Upload extends SpaceFields {
  id: string
  /** the creator */
  userId: string
  kind: UploadKind
  name: string
  contentType: string
  bytes: number
  sha256: string
  lines: number
  lastUsedAt: IsoDate | null
  createdAt: IsoDate
}
