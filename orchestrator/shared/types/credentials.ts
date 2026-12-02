import type { CredentialKind } from '../utils/enums'
import type { IsoDate } from './common'
import type { SpaceFields } from './groups'

// Git credential representation (docs/api.md §4.5; docs/data-model.md §4.9). The token is write-only. A credential
// lives in a space: `groupId`/`group` for a group space, `ownerId` for a personal one; `userId` is its creator.
// `Credential` collides with the DOM global of the same name when auto-imported into app code; import it explicitly or
// use the `GitCredential` alias there.

export interface Credential extends SpaceFields {
  id: string
  /** the creator */
  userId: string
  kind: CredentialKind
  name: string
  host: string
  username: string
  last4: string
  lastUsedAt: IsoDate | null
  createdAt: IsoDate
  updatedAt: IsoDate
}

export type GitCredential = Credential
