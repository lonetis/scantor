import type { EditorState } from '../utils/enums'
import type { IsoDate } from './common'
import type { GroupRef } from './groups'

// Editor representations (docs/api.md §4.18).

export interface EditorStatus {
  state: EditorState
  startedAt: IsoDate | null
  lastActivityAt: IsoDate | null
  idleTimeoutMs: number
  error: string | null
  /** the groups whose workspaces the starting or running editor mounts (at /home/coder/groups/<name>); else empty */
  groups: GroupRef[]
  /** the caller's memberships differ from the mounted groups: a restart mounts the current ones */
  restartRequired: boolean
}

export interface EditorSession {
  url: string
  expiresAt: IsoDate
  editor: { state: 'starting' | 'running'; startedAt: IsoDate | null; lastActivityAt: IsoDate | null }
}
