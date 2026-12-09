import { mkdir, writeFile } from 'node:fs/promises'
import { request, type APIRequestContext } from '@playwright/test'
import type { Disclaimer } from '#shared/types/disclaimer'
import type { Health } from '#shared/types/instance'
import type { ItemList } from '#shared/types/common'
import type { Node } from '#shared/types/nodes'
import { env } from './helpers/env'
import { verifyVectors } from './helpers/keys'
import { resetLocks } from './helpers/limiter'
import { DISCLAIMER_TUNNEL_URL, DISCLAIMER_URL, resetSingletonLocks, SHARED_DISCLAIMER_PAGE } from './helpers/singletons'
import { signIn } from './helpers/users'

// Global setup (docs/testing.md §7.6). Fails loudly: every problem throws, nothing is swallowed, so a broken stack
// stops the run here instead of surfacing as hundreds of unrelated test failures.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The nodes every run shares: the built-in node and the simulated remote node. */
const SHARED_NODES = ['builtin', 'remote-1']

async function waitForHealth(): Promise<void> {
  const context = await request.newContext({ baseURL: env.publicUrl })
  try {
    const deadline = Date.now() + 120_000
    let last = 'no answer'
    for (;;) {
      try {
        const response = await context.get('/api/health')
        const body = (await response.json()) as Health
        if (response.ok() && body.status === 'ok') return
        last = `${response.status()} ${JSON.stringify(body)}`
      } catch (error) {
        last = String(error)
      }
      if (Date.now() > deadline) throw new Error(`${env.publicUrl}/api/health is not ok after 120 s: ${last}`)
      await sleep(2000)
    }
  } finally {
    await context.dispose()
  }
}

/**
 * Waits until the stand-in Cloudflare Tunnel (docs/testing.md §7.3) reaches the orchestrator as a tunnel request. The
 * orchestrator resolves `cloudflared` again after a tunnel request from an unknown peer at most every 5 s, so a stand-in
 * that started after its last lookup gets 421 for a few seconds.
 */
async function waitForTunnel(): Promise<void> {
  const context = await request.newContext({ baseURL: env.tunnelUrl })
  try {
    const deadline = Date.now() + 60_000
    let last = 'no answer'
    for (;;) {
      try {
        const response = await context.get('/api/health')
        if (response.ok() && ((await response.json()) as Health).status === 'ok') return
        last = `${response.status()} ${await response.text()}`
      } catch (error) {
        last = String(error)
      }
      if (Date.now() > deadline) throw new Error(`${env.tunnelUrl}/api/health is not ok through the stand-in tunnel after 60 s: ${last}`)
      await sleep(1000)
    }
  } finally {
    await context.dispose()
  }
}

export default async function globalSetup(): Promise<void> {
  const keyProblems = verifyVectors()
  if (keyProblems.length > 0) throw new Error(`helpers/keys.ts disagrees with corpora/keys-vectors.json:\n  ${keyProblems.join('\n  ')}`)

  await waitForHealth()
  await waitForTunnel()

  await mkdir(env.paths.auth, { recursive: true })
  await resetLocks()
  await resetSingletonLocks()

  const admin = await request.newContext({ baseURL: env.publicUrl, extraHTTPHeaders: { Origin: env.publicUrl } })
  try {
    const signedIn = await signIn(admin, env.admin.email, env.admin.password)
    if (signedIn.status !== 200) throw new Error(`the seeded admin ${env.admin.email} cannot sign in: ${signedIn.status} ${signedIn.raw.toString('utf8')}`)
    await admin.storageState({ path: env.paths.adminState })

    const openapi = await admin.get('/api/docs/openapi.json')
    if (!openapi.ok()) throw new Error(`GET /api/docs/openapi.json answered ${openapi.status()}`)
    await writeFile(env.paths.openapi, await openapi.body())

    const nodes = await admin.get('/api/nodes')
    if (!nodes.ok()) throw new Error(`listNodes answered ${nodes.status()}: ${await nodes.text()}`)
    const items = ((await nodes.json()) as ItemList<Node>).items
    for (const name of SHARED_NODES) {
      const node = items.find((n) => n.name === name)
      if (node?.state !== 'online') throw new Error(`node ${name} is ${node ? node.state : 'missing'}, expected online`)
    }
    await waitForNodeResolvers(admin)
    await publishDisclaimerPage(admin)
  } finally {
    await admin.dispose()
  }
}

/**
 * Publishes the shared disclaimer page (helpers/singletons.ts SHARED_DISCLAIMER_PAGE: enabled, Markdown, with the
 * opt-out form) and waits until Traefik and the stand-in tunnel serve it. Every spec may rely on it; none unpublishes
 * it or removes the form (docs/testing.md §7.6).
 */
async function publishDisclaimerPage(admin: APIRequestContext): Promise<void> {
  const response = await admin.patch('/api/disclaimer', { data: SHARED_DISCLAIMER_PAGE })
  if (!response.ok()) throw new Error(`updateDisclaimer answered ${response.status()}: ${await response.text()}`)
  const page = (await response.json()) as Disclaimer
  if (page.url !== DISCLAIMER_URL) throw new Error(`the stack's SCANTOR_DISCLAIMER_URL is ${page.url}, expected ${DISCLAIMER_URL} (tests/docker/stack.env)`)
  if (!page.published || !page.formActive) throw new Error(`the shared disclaimer page is not published with the opt-out form: ${JSON.stringify(page)}`)
  for (const base of [DISCLAIMER_URL, DISCLAIMER_TUNNEL_URL]) await waitForDisclaimerPage(base)
}

/** Waits until the disclaimer page at `base` answers 200 with the opt-out form. */
async function waitForDisclaimerPage(base: string): Promise<void> {
  const context = await request.newContext({ baseURL: base })
  try {
    const deadline = Date.now() + 60_000
    let last = 'no answer'
    for (;;) {
      try {
        const response = await context.get('/', { maxRedirects: 0 })
        const html = await response.text()
        if (response.status() === 200 && html.includes('id="opt-out"')) return
        last = `${response.status()} ${html.slice(0, 300)}`
      } catch (error) {
        last = String(error)
      }
      if (Date.now() > deadline) throw new Error(`${base}/ does not serve the disclaimer page with the opt-out form after 60 s: ${last}`)
      await sleep(1000)
    }
  } finally {
    await context.dispose()
  }
}

/**
 * Waits until the node resolvers of the shared nodes are ready (docs/nodes.md §6.11). A worker created before is
 * given Docker's own DNS for its whole life, so specs that look at how workers resolve would see the wrong path.
 */
async function waitForNodeResolvers(admin: APIRequestContext): Promise<void> {
  const deadline = Date.now() + 180_000
  let last: Record<string, unknown> = {}
  for (;;) {
    const response = await admin.get('/api/nodes')
    if (!response.ok()) throw new Error(`listNodes answered ${response.status()}: ${await response.text()}`)
    const items = ((await response.json()) as ItemList<Node>).items
    last = Object.fromEntries(SHARED_NODES.map((name) => [name, items.find((n) => n.name === name)?.info?.resolver ?? null]))
    if (SHARED_NODES.every((name) => (last[name] as { state?: string } | null)?.state === 'ready')) return
    if (Date.now() > deadline) throw new Error(`the node resolvers of ${SHARED_NODES.join(' and ')} are not ready after 180 s: ${JSON.stringify(last)}`)
    await sleep(2000)
  }
}
