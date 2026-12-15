import type { Locator, Page } from '@playwright/test'
import type { Node } from '#shared/types/nodes'
import type { Scan } from '#shared/types/scans'
import { ok, type ApiClient } from '../helpers/api-client'
import { builtinNode, NodeTracker, settingsOn } from '../helpers/api-platform-nodes'
import { env } from '../helpers/env'
import { fakeWorkerMetrics } from '../helpers/fake-daemon'
import { waitForNode, waitForOverridesApplied } from '../helpers/node-resolver'
import { expectToast } from '../helpers/ui'
import { deleteOwnScans, fillNumber, sharedTask, startOwnScan } from '../helpers/ui-scans-kit'
import { isApiRequest, nodeRoutedContext, openPage, recordApiRequests, reloadPage, revisitTab, workerTenant } from '../helpers/ui-shell-tasks'
import { expect, test as base, unique } from '../fixtures'

// The worker's tenant under a session file of its own, and the dashboard's requests sent from Node (helpers/ui-shell-tasks.ts).
const test = base.extend<{ nodes: NodeTracker }>({
  user: [workerTenant, { scope: 'worker' }],
  context: nodeRoutedContext,
  nodes: async ({ adminApi, openapi }, use) => {
    const tracker = new NodeTracker(adminApi, openapi)
    await use(tracker)
    await tracker.dispose()
  },
})

// The node canvas of /admin/nodes, its cards' controls, the node page's node metrics and the usage columns of the nodes
// table (docs/ui.md §5.15). Tests create their own nodes (unjoined records, or fake daemons in pools of their own,
// helpers/api-platform-nodes.ts) and scans of the worker's tenant that only those nodes can take; the built-in node and
// remote-1 are only read (docs/testing.md §9). The stack holds the nodes of every concurrent spec, so a test that clicks
// in a card first stores a canvas (UI preference `nodeCanvas`, docs/ui.md §14) that shows that card alone at the top
// left at zoom 1, far from the auto layout of the others.

// The seeded admin's saved session; overriding the storage state also spares the worker's tenant (and its sign-in).
test.use({ role: 'admin', storageState: env.paths.adminState })
test.afterEach(deleteOwnScans)

const BUILTIN_HINT = "The built-in node's token is derived from SCANTOR_SECRET"
/** How far from the auto layout an isolated card is stored, in canvas pixels (within the bounds of docs/ui.md §14). */
const ISOLATED = 100_000
/** Where an isolated card is drawn: its top left corner on the canvas at zoom 1. */
const CARD_AT = 40

type CanvasPrefs = { positions: Record<string, { x: number; y: number }>; viewport: { x: number; y: number; zoom: number } | null }

/** The card of a node on the canvas. */
function canvasCard(page: Page, nodeId: string): Locator {
  return page.locator(`[data-node-id="${nodeId}"]`)
}

/**
 * Stores the node canvas the next page load opens with. Written once per tab (sessionStorage marks it), before the app
 * starts, so a reload keeps what the page stored itself (the app flushes its preferences when it unloads).
 */
async function seedCanvas(page: Page, nodeCanvas: CanvasPrefs): Promise<void> {
  await page.addInitScript(
    ({ value }) => {
      if (sessionStorage.getItem('node-canvas-seeded')) return
      sessionStorage.setItem('node-canvas-seeded', '1')
      localStorage.setItem('scantor-ui', JSON.stringify({ v: 1, resultColumns: {}, queries: {}, testRunDrafts: {}, filters: {}, nodeCanvas: value }))
    },
    { value: nodeCanvas },
  )
}

/** Opens the node canvas with the card of `nodeId` alone at its top left at zoom 1 and returns the card. */
async function openCard(page: Page, nodeId: string): Promise<Locator> {
  await seedCanvas(page, {
    positions: { [nodeId]: { x: -ISOLATED, y: -ISOLATED } },
    viewport: { x: ISOLATED + CARD_AT, y: ISOLATED + CARD_AT, zoom: 1 },
  })
  await openPage(page, '/admin/nodes')
  const card = canvasCard(page, nodeId)
  // vue-flow shows a card once it has measured it.
  await expect(card).toBeVisible({ timeout: 20_000 })
  return card
}

/** Opens the node canvas with the master card (which holds the built-in node's card) at its top left at zoom 1. */
async function openMaster(page: Page): Promise<void> {
  await seedCanvas(page, { positions: {}, viewport: { x: CARD_AT, y: CARD_AT, zoom: 1 } })
  await openPage(page, '/admin/nodes')
}

/** The node canvas the page stored (`scantor-ui` → `nodeCanvas`). */
async function storedCanvas(page: Page): Promise<CanvasPrefs | null> {
  return page.evaluate(() => {
    const raw = localStorage.getItem('scantor-ui')
    return raw ? ((JSON.parse(raw) as { nodeCanvas?: CanvasPrefs }).nodeCanvas ?? null) : null
  })
}

/** A node record without a daemon in a pool of its own: it never takes workers. */
async function unjoinedNode(nodes: NodeTracker, prefix: string, body: { pool?: string; labels?: Record<string, string> } = {}): Promise<Node> {
  return ok(await nodes.create({ name: unique(prefix), pool: body.pool ?? unique('pool'), labels: body.labels }), 'createNode').node
}

async function getNode(adminApi: ApiClient, nodeId: string): Promise<Node> {
  return ok(await adminApi.call<Node>('getNode', { path: { nodeId } }), 'getNode')
}

/** Small runner settings in one pool: the scan's workers wait for a node of that pool. */
function settingsInPool(pool: string, workers: number): Record<string, unknown> {
  return { workers, processes: 1, resources: { cpus: 0.25, memoryMiB: 256 }, nodeSelector: { pool } }
}

/** The cell of a column of the nodes table, by the column header's position. */
async function cell(page: Page, row: Locator, header: string): Promise<Locator> {
  const headers = await page.getByLabel('Nodes', { exact: true }).locator('thead th').allInnerTexts()
  const index = headers.findIndex((text) => text.trim() === header)
  if (index < 0) throw new Error(`no column ${header} in ${JSON.stringify(headers)}`)
  return row.locator('td').nth(index)
}

test.describe('node canvas', () => {
  test('/admin/nodes opens the node canvas; the Table tab shows the table and only the open view polls', { tag: ['@UI-ADMIN-021'] }, async ({ page }) => {
    const requests = recordApiRequests(page)
    const isOverview = (url: URL) => url.pathname === '/api/nodes/overview'
    // The table's list: listNodes without a filter (the sidebar reads the offline nodes with `state`).
    const isList = (url: URL) => url.pathname === '/api/nodes' && url.search === ''

    await openPage(page, '/admin/nodes')
    const views = page.getByLabel('Node views')
    await expect(views.getByRole('tab', { name: 'Canvas', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('node-canvas')).toBeVisible()
    await expect.poll(() => requests.some((request) => isOverview(request.url))).toBe(true)
    await expect(page.getByLabel('Nodes', { exact: true })).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: 'Filter by pool' })).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: 'Filter by state' })).toHaveCount(0)
    expect(requests.filter((request) => isList(request.url))).toEqual([])

    const listed = page.waitForRequest((request) => isApiRequest(request, 'GET', '/api/nodes') && new URL(request.url()).search === '')
    await views.getByRole('tab', { name: 'Table', exact: true }).click()
    await expect(page).toHaveURL(/[?&]view=table(&|$)/)
    await listed
    await expect(page.getByLabel('Nodes', { exact: true })).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'Filter by pool' })).toBeVisible()
    await expect(page.getByTestId('node-canvas')).toHaveCount(0)

    // Every poll of the page reads at once when it becomes visible again: the table's list, never the overview.
    requests.length = 0
    const relisted = page.waitForRequest((request) => isApiRequest(request, 'GET', '/api/nodes') && new URL(request.url()).search === '')
    await revisitTab(page)
    await relisted
    expect(requests.filter((request) => isOverview(request.url))).toEqual([])

    await views.getByRole('tab', { name: 'Canvas', exact: true }).click()
    await expect(page).toHaveURL((url) => url.pathname === '/admin/nodes' && !url.searchParams.has('view'))
    await expect(page.getByTestId('node-canvas')).toBeVisible()
  })

  test('the node canvas draws the master with the built-in node, remote-1 and their node metrics', { tag: ['@UI-ADMIN-022'] }, async ({ page, adminApi }) => {
    test.setTimeout(150_000)
    const shared = ok(await adminApi.listNodes(), 'listNodes').items.filter((node) => node.builtIn || node.name === 'remote-1')
    expect(shared.map((node) => node.name).sort()).toEqual(['builtin', 'remote-1'])
    for (const node of shared) {
      await waitForNode(adminApi, node.id, 'node metrics', (current) => typeof current.metrics?.cpu?.usage === 'number' && !!current.metrics.memory, 90_000)
    }

    await openPage(page, '/admin/nodes')
    const master = page.getByRole('group', { name: /^Master: health (ok|degraded), version \S+$/ })
    await expect(master).toBeVisible({ timeout: 20_000 })
    for (const title of ['Health', 'Services', 'Waiting for placement']) await expect(master.getByRole('heading', { name: title, exact: true })).toBeVisible()
    await expect(master).toContainText(/Nodes report every \d+(\.\d)?s/)
    for (const component of ['mongo', 'rabbitmq', 's3', 'registry']) await expect(master).toContainText(component)

    for (const node of shared) {
      const card = canvasCard(page, node.id)
      await expect(card).toBeVisible()
      await expect(card.getByRole('link', { name: node.name, exact: true })).toHaveAttribute('href', `/admin/nodes/${node.id}`)
      await expect(card.locator('[data-state="online"]')).toBeVisible()
      await expect(card).toContainText(`${node.info!.os}/${node.info!.arch}`)
      await expect(card.getByText('Workers', { exact: true })).toBeVisible()
      for (const metric of ['cpu', 'memory', 'disk', 'network']) await expect(card.locator(`[data-metric="${metric}"]`)).toBeVisible()
      // The sparklines are images named by their current value.
      await expect(card.getByRole('img', { name: new RegExp(`^${node.name}: CPU usage over the last 15 minutes, now \\d+\\.\\d %$`) })).toBeVisible()
      await expect(card.getByRole('img', { name: new RegExp(`^${node.name}: Memory usage over the last 15 minutes, now \\d+\\.\\d %$`) })).toBeVisible()
    }
    const builtin = shared.find((node) => node.builtIn)!
    await expect(canvasCard(page, builtin.id).getByText('built-in', { exact: true })).toBeVisible()
    // An edge from the master to every remote node, none to the built-in node (it sits in the master card).
    await expect(page.getByRole('img', { name: /^Master to node remote-1: online/ })).toBeAttached()
    await expect(page.getByRole('img', { name: new RegExp(`^Master to node ${builtin.name}:`) })).toHaveCount(0)
  })

  test(
    'a node card lists the scans on its node with their workers as chips by state and role',
    { tag: ['@UI-ADMIN-023'] },
    async ({ page, nodes, user, openapi }) => {
      // Placement on a fake node takes up to a minute while the shared stack is busy; the task may still be building.
      test.setTimeout(300_000)
      const throws = await sharedTask(user, openapi, 'throws')
      const fake = await nodes.fake({ metrics: {} })
      await fake.online()
      const scanName = unique('canvas-chips')
      const scan: Scan = await startOwnScan(user, openapi, { revision: throws.revision.id, name: scanName, settings: settingsOn(fake, { workers: 2 }) })
      const { scheduler, runners } = await fake.waitForScanWorkers(scan.id, 2)
      fake.reportRunning(scheduler, ...runners)
      await fake.setWorkerMetrics([fakeWorkerMetrics(scheduler.workerId), ...runners.map((runner) => fakeWorkerMetrics(runner.workerId, { cpuCores: 0.75 }))])

      const card = await openCard(page, fake.id)
      const group = card.locator(`[data-scan-id="${scan.id}"]`)
      await expect(group.getByRole('link', { name: scanName, exact: true })).toHaveAttribute('href', `/scans/${scan.id}`)
      await expect(group).toContainText('2 runners + scheduler', { timeout: 30_000 })

      // The fake daemon reports the containers running; without a runtime bootstrap the workers stay `starting`
      // (docs/data-model.md §6.6), which is the state the chips show.
      const schedulerChip = group.locator(`[data-worker-id="${scheduler.workerId}"]`)
      await expect(schedulerChip).toHaveAttribute('data-worker-state', 'starting', { timeout: 30_000 })
      await expect(schedulerChip).toHaveAttribute('data-worker-role', 'scheduler')
      await expect(schedulerChip).toHaveClass(/rounded-full/)
      const runner = runners[0]!
      const short = runner.workerId.slice(0, 8)
      const runnerChip = group.locator(`[data-worker-id="${runner.workerId}"]`)
      await expect(runnerChip).toHaveAttribute('data-worker-state', 'starting')
      await expect(runnerChip).toHaveAttribute('data-worker-role', 'runner')
      await expect(runnerChip).not.toHaveClass(/rounded-full/)
      await expect(runnerChip).toHaveAttribute('role', 'img')
      await expect(runnerChip).toHaveAttribute(
        'aria-label',
        new RegExp(`^Worker ${short} of scan ${scanName}: runner, starting, .*, CPU 0\\.75 cores, memory 128 MiB of 512 MiB$`),
      )
      await runnerChip.hover()
      const tooltip = page.getByRole('tooltip')
      for (const line of [`Worker ${short}`, `Scan ${scanName}`, 'runner · starting', 'CPU 0.75 cores', 'Memory 128 MiB of 512 MiB'])
        await expect(tooltip).toContainText(line)

      // The fake daemon's node metrics (helpers/fake-daemon.ts fakeMetricsReport).
      await expect(card.locator('[data-metric="cpu"]')).toContainText('25.0 %')
      await expect(card.locator('[data-metric="network"]')).toContainText('↓ 122 KiB/s')
    },
  )

  test(
    'a dragged card keeps its position after a reload; the zoom controls and "Arrange nodes" reset the canvas',
    { tag: ['@UI-ADMIN-024'] },
    async ({ page, nodes }) => {
      const node = await unjoinedNode(nodes, 'canvas-drag')
      const card = await openCard(page, node.id)
      const before = (await card.boundingBox())!
      // Drag by the pool line of the header, which holds no control.
      const handle = (await card.locator('header p').first().boundingBox())!
      const start = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 }
      await page.mouse.move(start.x, start.y)
      await page.mouse.down()
      await page.mouse.move(start.x + 60, start.y + 30, { steps: 5 })
      await page.mouse.move(start.x + 150, start.y + 90, { steps: 5 })
      await page.mouse.up()
      const near = (value: number, expected: number) => Math.abs(value - expected) <= 2
      // vue-flow starts the drag with the first move, so the card follows the pointer from there.
      await expect.poll(async () => (await card.boundingBox())!.x - before.x).toBeGreaterThan(100)
      const dragged = (await card.boundingBox())!
      expect(dragged.y - before.y).toBeGreaterThan(50)
      // Written when the drag ends, in canvas pixels (zoom 1): the card's new place.
      await expect
        .poll(async () => {
          const position = (await storedCanvas(page))?.positions[node.id]
          return !!position && near(position.x, -ISOLATED + dragged.x - before.x) && near(position.y, -ISOLATED + dragged.y - before.y)
        })
        .toBe(true)

      await reloadPage(page)
      await expect(card).toBeVisible({ timeout: 20_000 })
      const reloaded = (await card.boundingBox())!
      expect(near(reloaded.x, dragged.x) && near(reloaded.y, dragged.y), `the card at ${JSON.stringify(reloaded)}, dragged to ${JSON.stringify(dragged)}`).toBe(
        true,
      )

      // "Zoom in" keeps the zoom for the next visit, "Fit view" forgets it.
      await page.getByRole('button', { name: 'Zoom in', exact: true }).click()
      await expect.poll(async () => (await storedCanvas(page))?.viewport?.zoom ?? 0).toBeGreaterThan(1)
      await expect.poll(async () => (await card.boundingBox())!.width).toBeGreaterThan(before.width + 10)
      await page.getByRole('button', { name: 'Fit view', exact: true }).click()
      await expect.poll(async () => (await storedCanvas(page))?.viewport ?? null).toBeNull()

      // "Arrange nodes" returns every card to the auto layout and forgets the positions and the viewport.
      await page.getByRole('button', { name: 'Arrange nodes', exact: true }).click()
      await expect.poll(async () => storedCanvas(page)).toEqual({ positions: {}, viewport: null })
      await expect(card).toBeVisible()
    },
  )
})

test.describe('node card controls', () => {
  test('a card edits its node and cordons it', { tag: ['@UI-ADMIN-025'] }, async ({ page, adminApi, nodes }) => {
    const node = await unjoinedNode(nodes, 'canvas-edit', { labels: { zone: 'a' } })
    const name = node.name
    const pool = unique('pool')
    const card = await openCard(page, node.id)

    await card.getByRole('button', { name: `Edit node ${name}`, exact: true }).click()
    const dialog = page.getByRole('dialog', { name: `Edit ${name}` })
    await expect(dialog.getByRole('textbox', { name: 'Value of zone' })).toHaveValue('a')
    await dialog.getByRole('textbox', { name: 'Pool' }).fill(pool)
    await dialog.getByRole('textbox', { name: 'Value of zone' }).fill('b')
    let patch = page.waitForRequest((request) => isApiRequest(request, 'PATCH', `/api/nodes/${node.id}`))
    await dialog.getByRole('button', { name: 'Save node' }).click()
    expect((await patch).postDataJSON()).toEqual({ pool, labels: { zone: 'b' } })
    await expectToast(page, `Node ${name} saved`)
    await expect(dialog).toBeHidden()
    await expect(card).toContainText(pool)
    await expect(card.getByText('zone=b', { exact: true })).toBeVisible()

    const cordon = card.getByRole('switch', { name: `Cordon ${name}` })
    await expect(cordon).not.toBeChecked()
    patch = page.waitForRequest((request) => isApiRequest(request, 'PATCH', `/api/nodes/${node.id}`))
    await cordon.click()
    expect((await patch).postDataJSON()).toEqual({ cordoned: true })
    await expectToast(page, `Node ${name} cordoned`)
    await expect(cordon).toBeChecked()
    await expect(card.getByText('cordoned', { exact: true })).toBeVisible()
    expect((await getNode(adminApi, node.id)).cordoned).toBe(true)

    patch = page.waitForRequest((request) => isApiRequest(request, 'PATCH', `/api/nodes/${node.id}`))
    await cordon.click()
    expect((await patch).postDataJSON()).toEqual({ cordoned: false })
    await expectToast(page, `Node ${name} no longer cordoned`)
    await expect(cordon).not.toBeChecked()
    await expect(card.getByText('cordoned', { exact: true })).toHaveCount(0)
    expect((await getNode(adminApi, node.id)).cordoned).toBe(false)
  })

  test(
    '"Node actions for <name>" on a card shows the join command, revokes the token and deletes the node',
    { tag: ['@UI-ADMIN-026'] },
    async ({ page, adminApi, nodes }) => {
      const node = await unjoinedNode(nodes, 'canvas-actions')
      const name = node.name
      const card = await openCard(page, node.id)
      await expect(card.getByRole('link', { name: `Open details of ${name}`, exact: true })).toHaveAttribute('href', `/admin/nodes/${node.id}`)

      const openActions = async () => {
        await card.getByRole('button', { name: `Node actions for ${name}`, exact: true }).click()
        const menu = page.getByRole('menu')
        await expect(menu).toBeVisible()
        return menu
      }
      // The card edits its node with a button of its own: the menu holds the rest of the table's actions.
      let menu = await openActions()
      await expect(menu.getByRole('menuitem')).toHaveText(['Show join command', 'Rotate token', 'Revoke token', 'Delete'])
      await menu.getByRole('menuitem', { name: 'Show join command' }).click()
      const join = page.getByRole('dialog', { name: `Join command of ${name}` })
      await expect(join.getByRole('region', { name: 'docker run' })).toContainText('${SCANTOR_NODE_TOKEN}')
      await join.getByRole('button', { name: 'Close' }).first().click()
      await expect(join).toBeHidden()

      menu = await openActions()
      await menu.getByRole('menuitem', { name: 'Revoke token' }).click()
      const revoke = page.getByRole('dialog', { name: `Revoke the token of ${name}` })
      await revoke.getByRole('button', { name: 'Revoke token' }).click()
      await expectToast(page, `Token of ${name} revoked`)
      await expect(card.locator('[data-state="revoked"]')).toBeVisible()
      expect((await getNode(adminApi, node.id)).state).toBe('revoked')

      menu = await openActions()
      await expect(menu.getByRole('menuitem', { name: 'Revoke token' })).toHaveAttribute('aria-disabled', 'true')
      await menu.getByRole('menuitem', { name: 'Delete', exact: true }).click()
      const remove = page.getByRole('dialog', { name: `Delete node ${name}` })
      await remove.getByLabel(`Type ${name} to confirm`).fill(name)
      await remove.getByRole('button', { name: 'Delete node' }).click()
      await expectToast(page, `Node ${name} deleted`)
      await expect(card).toHaveCount(0)
      expect((await adminApi.call('getNode', { path: { nodeId: node.id } })).status).toBe(404)
    },
  )

  test("the built-in node's card disables its token actions and Delete, and says why", { tag: ['@UI-ADMIN-026'] }, async ({ page, adminApi }) => {
    const builtin = await builtinNode(adminApi)
    await openMaster(page)
    const card = canvasCard(page, builtin.id)
    await expect(card).toBeVisible({ timeout: 20_000 })
    await card.getByRole('button', { name: `Node actions for ${builtin.name}`, exact: true }).click()
    const menu = page.getByRole('menu')
    await expect(menu.getByText(BUILTIN_HINT, { exact: true })).toBeVisible()
    for (const item of ['Rotate token', 'Revoke token', 'Delete']) {
      await expect(menu.getByRole('menuitem', { name: item, exact: true })).toHaveAttribute('aria-disabled', 'true')
    }
    await expect(menu.getByRole('menuitem', { name: 'Show join command' })).not.toHaveAttribute('aria-disabled', 'true')
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(card.getByRole('link', { name: `Open details of ${builtin.name}`, exact: true })).toHaveAttribute('href', `/admin/nodes/${builtin.id}`)
    expect((await getNode(adminApi, builtin.id)).state).toBe('online')
  })

  test(
    '"Edit overrides of <name>" on a card says why it is unavailable, and saves daemon overrides once the daemon reports',
    { tag: ['@UI-ADMIN-027'] },
    async ({ page, adminApi, nodes }) => {
      test.setTimeout(180_000)
      // A fake daemon that reports a daemon configuration and applies the overrides with every heartbeat.
      const fake = await nodes.fake({ daemonConfig: {} })
      fake.followOverrides = true
      const card = await openCard(page, fake.id)
      // The name and the tooltip add the reason while the button is unavailable: match it by its canonical prefix.
      const edit = card.getByRole('button', { name: new RegExp(`^Edit overrides of ${fake.name}(?::|$)`) })
      const blocked = `Edit overrides of ${fake.name}: No daemon instance holds the lease of this node`
      // Before its daemon says hello, no instance holds the lease: the button stays focusable to say so.
      await expect(edit).toBeDisabled()
      await expect(edit).toHaveAccessibleName(blocked)
      await edit.focus()
      await expect(page.getByRole('tooltip')).toHaveText(blocked)
      await edit.blur()

      await fake.online()
      await waitForNode(adminApi, fake.id, 'its daemon configuration', (node) => !!node.daemonConfig, 30_000)
      await expect(edit).toBeEnabled({ timeout: 30_000 })
      await expect(edit).toHaveAccessibleName(`Edit overrides of ${fake.name}`)
      await edit.click()
      const dialog = page.getByRole('dialog', { name: `Daemon overrides of ${fake.name}` })
      await dialog.getByRole('spinbutton', { name: 'Max workers', exact: true }).fill('5')
      const patch = page.waitForRequest((request) => isApiRequest(request, 'PATCH', `/api/nodes/${fake.id}/daemon-overrides`))
      await dialog.getByRole('button', { name: /^save/i }).click()
      expect((await patch).postDataJSON()).toEqual({ maxWorkers: 5 })
      await expectToast(page, `Daemon overrides of ${fake.name} saved`)
      await expect(dialog).toBeHidden()
      // The daemon applies the override and reports the capacity it gives.
      await waitForOverridesApplied(adminApi, fake.id, (applied) => applied.values.maxWorkers === 5)
      await expect(card).toContainText('0 / 5', { timeout: 30_000 })
    },
  )
})

test.describe('node allocations on the node canvas', () => {
  test(
    '"Allocate scan to <name>" saves a node allocation of an active scan for this node only',
    { tag: ['@UI-ADMIN-028'] },
    async ({ page, adminApi, nodes, user, openapi }) => {
      test.setTimeout(240_000)
      const throws = await sharedTask(user, openapi, 'throws')
      // A node that never joins in a pool of its own: the scan's runners wait for it and never run.
      const pool = unique('canvas-alloc')
      const node = await unjoinedNode(nodes, 'canvas-alloc', { pool })
      const scanName = unique('alloc-canvas')
      const scan = await startOwnScan(user, openapi, { revision: throws.revision.id, name: scanName, settings: settingsInPool(pool, 2) })

      const card = await openCard(page, node.id)
      await expect(card.getByText('No workers on this node.', { exact: true })).toBeVisible()
      await card.getByRole('button', { name: `Allocate scan to ${node.name}`, exact: true }).click()
      const dialog = page.getByRole('dialog', { name: `Allocate a scan to ${node.name}` })
      // USelectMenu triggers are buttons named by their aria-label.
      await dialog.getByRole('button', { name: 'Scan to allocate', exact: true }).click()
      await page.getByPlaceholder('Search scans by name…').fill(scanName)
      await page.getByRole('option').filter({ hasText: scanName }).click()
      await expect(dialog.getByText('2 runner workers; 0 allocated on 0 nodes, 2 floating.', { exact: true })).toBeVisible()
      const save = dialog.getByRole('button', { name: 'Save node allocation' })
      await expect(save).toBeDisabled()

      await fillNumber(dialog.getByRole('spinbutton', { name: `Allocated workers of ${scanName} on ${node.name}` }), '1', dialog)
      const patch = page.waitForRequest((request) => isApiRequest(request, 'PATCH', `/api/scans/${scan.id}/node-allocations`))
      await save.click()
      expect((await patch).postDataJSON()).toEqual({ nodes: [{ nodeId: node.id, workers: 1, maxWorkers: null }] })
      await expectToast(page, 'Node allocation saved')
      await expect(dialog).toHaveCount(0)
      expect(ok(await adminApi.getScan(scan.id), 'getScan').nodeAllocations).toEqual([{ nodeId: node.id, nodeName: node.name, workers: 1, maxWorkers: null }])
      // The card lists the scan by its node allocation (none of its workers is on the node).
      const group = card.locator(`[data-scan-id="${scan.id}"]`)
      await expect(group.getByRole('link', { name: scanName, exact: true })).toBeVisible()
      await expect(group).toContainText('0 runners · allocated 1')
    },
  )

  test(
    '"Edit node allocation of <scan> on <name>" edits the node allocation and scan node limit in the card',
    { tag: ['@UI-ADMIN-029'] },
    async ({ page, adminApi, nodes, user, openapi }) => {
      test.setTimeout(240_000)
      const throws = await sharedTask(user, openapi, 'throws')
      const pool = unique('canvas-alloc')
      const node = await unjoinedNode(nodes, 'canvas-limit', { pool })
      // A second node of the pool holds the scan's other runner: the two node allocations use up its 2 workers.
      const other = await unjoinedNode(nodes, 'canvas-limit', { pool })
      const scanName = unique('limit-canvas')
      const scan = await startOwnScan(user, openapi, { revision: throws.revision.id, name: scanName, settings: settingsInPool(pool, 2) })
      ok(
        await adminApi.call('updateScanNodeAllocations', {
          path: { scanId: scan.id },
          body: {
            nodes: [
              { nodeId: node.id, workers: 1 },
              { nodeId: other.id, workers: 1 },
            ],
          },
        }),
        'updateScanNodeAllocations',
      )

      const card = await openCard(page, node.id)
      const group = card.locator(`[data-scan-id="${scan.id}"]`)
      await expect(group).toContainText('allocated 1')
      const editButton = group.getByRole('button', { name: `Edit node allocation of ${scanName} on ${node.name}`, exact: true })
      await editButton.click()
      const form = card.getByRole('form', { name: `Node allocation of ${scanName} on ${node.name}` })
      const allocated = form.getByRole('spinbutton', { name: `Allocated workers of ${scanName} on ${node.name}` })
      const limit = form.getByRole('spinbutton', { name: `Scan node limit of ${scanName} on ${node.name}` })
      const save = form.getByRole('button', { name: `Save node allocation of ${scanName}`, exact: true })
      await expect(allocated).toHaveValue('1')
      await expect(limit).toHaveValue('')
      const requests = recordApiRequests(page)
      const patches = () => requests.filter((request) => request.method === 'PATCH')

      // An allocation above the limit is explained before any request.
      await fillNumber(allocated, '3', form)
      await fillNumber(limit, '2', form)
      await expect(form.getByRole('alert')).toHaveText('The allocated workers must be at most the limit')
      await expect(save).toBeDisabled()

      // More allocated runners on this node than the scan has: explained before any request too.
      await fillNumber(limit, '', form)
      await expect(form.getByRole('alert')).toHaveText('The scan has only 2 runner workers: scale the scan first (“Scale scan” on its page).')
      await expect(save).toBeDisabled()

      // Within the scan's workers here, but above them with the other node's allocation: the server's refusal shows in
      // the card and points to the scan page (the card has no workers field).
      await fillNumber(allocated, '2', form)
      await expect(form.getByRole('alert')).toHaveCount(0)
      await save.click()
      await expect(form.getByRole('alert')).toHaveText(
        'The node allocations sum to 3 workers, more than the scan’s 2. Scale the scan first (“Scale scan” on its page) or lower its node allocations on other nodes (“Node allocations”).',
      )
      expect(patches()).toHaveLength(1)

      await fillNumber(allocated, '1', form)
      await fillNumber(limit, '2', form)
      let patch = page.waitForRequest((request) => isApiRequest(request, 'PATCH', `/api/scans/${scan.id}/node-allocations`))
      await save.click()
      expect((await patch).postDataJSON()).toEqual({ nodes: [{ nodeId: node.id, workers: 1, maxWorkers: 2 }] })
      await expectToast(page, 'Node allocation saved')
      await expect(form).toHaveCount(0)
      await expect(group).toContainText('allocated 1 · limit 2')

      // Emptying both values removes the node allocation; the scan leaves the card.
      await editButton.click()
      await fillNumber(allocated, '', form)
      await fillNumber(limit, '', form)
      await expect(form).toContainText('Saving without both values removes the node allocation.')
      patch = page.waitForRequest((request) => isApiRequest(request, 'PATCH', `/api/scans/${scan.id}/node-allocations`))
      await save.click()
      expect((await patch).postDataJSON()).toEqual({ nodes: [{ nodeId: node.id, workers: null, maxWorkers: null }] })
      await expectToast(page, 'Node allocation removed')
      await expect(group).toHaveCount(0)
      await expect(card.getByText('No workers on this node.', { exact: true })).toBeVisible()
      // The other node's allocation stays.
      expect(ok(await adminApi.getScan(scan.id), 'getScan').nodeAllocations.map((entry) => [entry.nodeId, entry.workers])).toEqual([[other.id, 1]])
    },
  )
})

test.describe('node metrics', () => {
  test(
    'the node page charts the node metrics over a chosen window, and the nodes table shows the CPU and memory usage',
    { tag: ['@UI-ADMIN-030'] },
    async ({ page, adminApi, nodes }) => {
      test.setTimeout(150_000)
      // A fake daemon with the node metrics of helpers/fake-daemon.ts fakeMetricsReport.
      const fake = await nodes.fake({ metrics: {} })
      await fake.online()
      await waitForNode(adminApi, fake.id, 'node metrics', (node) => node.metrics !== null, 30_000)

      await openPage(page, `/admin/nodes/${fake.id}`)
      const region = page.getByRole('region', { name: 'Node metrics', exact: true })
      await expect(region).toHaveAttribute('data-testid', 'node-metrics')
      await expect(region.locator('[data-state="ready"]')).toBeVisible()
      const chart = (key: string) => region.locator(`[data-metric="${key}"]`)
      await expect(chart('cpu')).toContainText('25.0 %')
      await expect(chart('cpu')).toContainText('8 cores')
      await expect(chart('load')).toContainText('1.50')
      await expect(chart('memory')).toContainText('4 GiB of 16 GiB')
      await expect(chart('disk')).toContainText('110 GiB free of 200 GiB')
      await expect(chart('network')).toContainText('↓ 122 KiB/s')
      await expect(chart('network')).toContainText('↑ 61 KiB/s')
      await expect(chart('activeWorkers')).toContainText('of 8 capacity')
      for (const key of ['workersCpu', 'workersMemory']) await expect(chart(key)).toBeVisible()
      await expect(region).toContainText('eth0')
      await expect(region.getByRole('img', { name: 'CPU usage over the last hour, now 25.0 %', exact: true })).toBeVisible()

      const read = page.waitForRequest(
        (request) => isApiRequest(request, 'GET', `/api/nodes/${fake.id}/metrics`) && new URL(request.url()).searchParams.get('window') === '15m',
      )
      await region.getByRole('combobox', { name: 'Metrics window' }).click()
      await page.getByRole('option', { name: 'Last 15 minutes', exact: true }).click()
      await read
      await expect(region.getByRole('img', { name: 'CPU usage over the last 15 minutes, now 25.0 %', exact: true })).toBeVisible()

      // The nodes table: the CPU and memory usage of the latest node metrics, colored from 90 %.
      await openPage(page, '/admin/nodes?view=table')
      const listed = page.waitForRequest(
        (request) => isApiRequest(request, 'GET', '/api/nodes') && new URL(request.url()).searchParams.get('pool') === fake.pool,
      )
      await page.getByRole('textbox', { name: 'Filter by pool' }).fill(fake.pool)
      await listed
      const row = page.getByLabel('Nodes', { exact: true }).locator(`tr[data-row-id="${fake.id}"]`)
      await expect(await cell(page, row, 'CPU usage')).toHaveText('25.0 %')
      await expect(await cell(page, row, 'Memory usage')).toHaveText('25.0 %')
      await fake.setMetrics({ cpu: { cores: 8, usage: 0.95 } })
      await expect(async () => {
        await revisitTab(page)
        await expect(await cell(page, row, 'CPU usage')).toHaveText('95.0 %', { timeout: 2_000 })
      }).toPass({ timeout: 30_000 })
      await expect((await cell(page, row, 'CPU usage')).locator('span')).toHaveClass(/text-error/)

      // A node without a daemon has none.
      const record = await unjoinedNode(nodes, 'canvas-metrics')
      await openPage(page, `/admin/nodes/${record.id}`)
      await expect(page.getByTestId('node-metrics')).toContainText("Not reported by the node's daemon.")
    },
  )
})
