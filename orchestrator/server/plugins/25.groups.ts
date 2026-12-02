import { defineNitroPlugin } from 'nitropack/runtime'
import { groupPurgeSteps } from '../services/groups'
import { groupDeleteJobKind } from '../services/groups/delete'
import { registerJobKind } from '../utils/jobs'
import { registerUserPurgeStep } from '../utils/user-purge'

// The groups area (docs/api.md §4 groups, docs/auth.md §6.5, docs/data-model.md §4.22): the `groupDelete` job kind
// (reconciler component, one at a time) and userPurge step 5, which removes the user from every group before any other
// step deletes the personal space. Domain areas register membership hooks (server/utils/groups.ts) from their own
// plugins. Registration only; nothing runs before boot.

export default defineNitroPlugin(() => {
  registerJobKind('groupDelete', groupDeleteJobKind)
  for (const step of groupPurgeSteps) registerUserPurgeStep(step)
})
