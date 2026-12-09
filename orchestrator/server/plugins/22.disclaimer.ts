import type { Server } from 'node:http'
import { defineNitroPlugin } from 'nitropack/runtime'
import { createDisclaimerServer, DISCLAIMER_LISTENER_PORT } from '../services/disclaimer/listener'
import { loadDisclaimerState } from '../services/disclaimer/settings'
import { recordOptOutSubmission } from '../services/metrics/catalogue'
import { submitOptOutRequest } from '../services/opt-outs/requests'
import { registerComponentTask } from '../utils/boot'
import { FailureLimiter } from '../utils/failure-limiter'
import { closeServer, listenWithRetry } from '../utils/http-listener'
import { useTrustedProxies } from '../utils/trusted-proxy'

// The disclaimer page (docs/api.md §9, security.md DSC-1..DSC-9): a dedicated HTTP listener on container port 3002 that
// serves the master's one public page and takes the submissions of its opt-out form. It runs where the `api` component
// runs, only while SCANTOR_DISCLAIMER_URL is set (otherwise the port stays closed), and starts with the components,
// after the trusted proxies were first resolved: their resolver (10.components) also holds the sandbox and scripts
// subnets whose peers may not submit (DSC-5) and refreshes them every 30 s.

const MINUTE_MS = 60_000
const LIMITER_MAX_KEYS = 100_000
const GET_LIMIT_PER_MINUTE = 600

export default defineNitroPlugin(() => {
  let server: Server | null = null
  let timer: NodeJS.Timeout | null = null

  registerComponentTask({
    component: 'api',
    name: 'disclaimer-listener',
    async start({ config, log }) {
      if (config.disclaimerUrl === null) {
        log.debug('disclaimer page off (SCANTOR_DISCLAIMER_URL is empty)')
        return
      }
      // Never null here: a disclaimer URL makes cloudflared a trusted proxy entry, so the resolver exists.
      const proxies = useTrustedProxies()
      if (!proxies) throw new Error('the disclaimer listener needs the trusted proxy resolver')
      const limiter = new FailureLimiter(Math.max(10, 2 * config.optOutSubmissionLimit), MINUTE_MS, LIMITER_MAX_KEYS)
      const getLimiter = new FailureLimiter(GET_LIMIT_PER_MINUTE, MINUTE_MS, LIMITER_MAX_KEYS)
      const listener = createDisclaimerServer({
        disclaimerUrl: config.disclaimerUrl,
        isTrustedProxy: proxies.isTrusted,
        limiter,
        getLimiter,
        isSandboxPeer: (peer) => proxies.isUntrustedPeer(peer),
        submissionLimit: config.optOutSubmissionLimit,
        retentionDays: config.optOutRequestRetentionDays,
        loadState: () => loadDisclaimerState(),
        submit: submitOptOutRequest,
        recordOutcome: recordOptOutSubmission,
        log,
      })
      await listenWithRetry(listener, DISCLAIMER_LISTENER_PORT, { name: 'disclaimer listener', retryAddressInUseMs: import.meta.dev ? 10_000 : 0, log })
      server = listener
      timer = setInterval(() => {
        limiter.sweep()
        getLimiter.sweep()
      }, MINUTE_MS)
      timer.unref()
      log.info('disclaimer listener started', { port: DISCLAIMER_LISTENER_PORT, disclaimerUrl: config.disclaimerUrl })
    },
    async stop() {
      if (timer) clearInterval(timer)
      timer = null
      if (server) await closeServer(server)
      server = null
    },
  })
})
