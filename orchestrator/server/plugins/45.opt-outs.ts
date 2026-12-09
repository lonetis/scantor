import { defineNitroPlugin } from 'nitropack/runtime'
import { OptOutRefreshLoop } from '../services/opt-outs/loop'
import { optOutPreviewJobKind } from '../services/opt-outs/preview'
import { optOutRefreshJobKind } from '../services/opt-outs/refresh'
import { registerComponentTask } from '../utils/boot'
import { registerJobKind } from '../utils/jobs'

// The opt-out list (docs/api.md tag opt-outs, docs/architecture.md §4.1):
//   reconciler  `optOutRefresh` jobs (one at a time): resolve domains and AS numbers, compile the blocklist, wake nodes
//   reconciler  `optOutPreview` jobs (one at a time): previews of pending opt-out requests within a budget
//   reconciler  the refresh loop every 15 s under the lock `optOutRefresh`: creates both jobs when they are due
// Registration only; nothing runs before boot.

export default defineNitroPlugin(() => {
  registerJobKind('optOutRefresh', optOutRefreshJobKind)
  registerJobKind('optOutPreview', optOutPreviewJobKind)

  let loop: OptOutRefreshLoop | null = null
  registerComponentTask({
    component: 'reconciler',
    name: 'opt-out-refresh',
    start({ log }) {
      loop = new OptOutRefreshLoop(log.child({ component: 'opt-out-refresh' }))
      loop.start()
    },
    async stop() {
      await loop?.stop()
      loop = null
    },
  })
})
