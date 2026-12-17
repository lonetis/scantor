import { defineNitroPlugin } from 'nitropack/runtime'
import { forgetExportLinkAccess } from '../services/exports/link-access'
import { registerGroupMembershipHook } from '../utils/groups'
import { registerUserLockoutHook } from '../utils/users'

// Export links (docs/api.md §9, security.md DL-9): /dl decides access per request (services/exports/link-access.ts),
// with a 5 s decision cache. A user who loses a group, is banned or deleted has the cached decisions of this process
// flushed at once; correctness never depends on these hooks (the request-time check is authoritative, the cache's TTL is
// the backstop for the other processes). Registration only; nothing runs before boot.

export default defineNitroPlugin(() => {
  registerGroupMembershipHook({
    name: 'export-links',
    // before the editor stop (order 50): a flush cannot fail
    order: 45,
    async run(userId) {
      forgetExportLinkAccess({ userId })
    },
  })
  registerUserLockoutHook({
    name: 'export-links',
    order: 45,
    async run(userId) {
      forgetExportLinkAccess({ userId })
    },
  })
})
