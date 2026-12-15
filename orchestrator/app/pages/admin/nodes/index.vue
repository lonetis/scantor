<script setup lang="ts">
import { refDebounced } from '@vueuse/core'
import type { NodeJoin, NodeWithToken, ScantorNode } from '#shared/types/nodes'

// Nodes (docs/ui.md §5.15) in two views (`?view=`): the node canvas (default) draws the master with the built-in
// node, every remote node with its node metrics and workers, and the workers waiting for placement, polled every 5 s;
// the table lists every node with capacity, usage and warnings, filtered by state and pool, polled every 10 s. Only the
// open view polls. Add a node (its token and join commands are shown once), edit and cordon, show the join command,
// rotate or revoke the token, delete; on the canvas's cards also the daemon overrides and a scan's node allocation. The
// canvas reads the overview again after every change it made.
definePageMeta({ admin: true })
useHead({ title: 'Nodes · scantor' })

const route = useRoute()
const router = useRouter()
const toast = useToast()
const { confirm } = useConfirm()

type View = 'canvas' | 'table'
const view = computed<View>({
  get: () => (route.query.view === 'table' ? 'table' : 'canvas'),
  set: (value) => void router.replace({ query: { ...route.query, view: value === 'canvas' ? undefined : value } }),
})
const views = [
  { label: 'Canvas', value: 'canvas', icon: 'i-lucide-workflow' },
  { label: 'Table', value: 'table', icon: 'i-lucide-table' },
]

const ANY = 'any'
const stateFilter = ref<string>(ANY)
const poolFilter = ref('')
const debouncedPool = refDebounced(poolFilter, 300)
const nodes = useNodes(
  () => ({
    state: stateFilter.value === ANY ? null : (stateFilter.value as NodeState),
    pool: debouncedPool.value,
  }),
  { enabled: () => view.value === 'table' },
)
const overview = useNodeOverview({ enabled: () => view.value === 'canvas' })
/** The nodes whose cordon a card's switch is changing. */
const cordoning = ref<ReadonlySet<string>>(new Set())

const refreshing = computed(() => (view.value === 'canvas' ? overview.refreshing.value : nodes.refreshing.value))

async function refresh(): Promise<void> {
  try {
    await (view.value === 'canvas' ? overview.refresh() : nodes.refresh())
  } catch (cause) {
    console.error('[nodes] refreshing failed', cause)
  }
}

const STATE_ITEMS = [{ label: 'Any state', value: ANY }, ...NODE_STATES.map((state) => ({ label: state, value: state }))]

const formOpen = ref(false)
const formMode = ref<'create' | 'edit'>('create')
const formNode = shallowRef<ScantorNode | null>(null)

const joinOpen = ref(false)
const joinNodeName = ref('')
const join = shallowRef<NodeJoin | null>(null)
const joinToken = ref<string | null>(null)

function openForm(mode: 'create' | 'edit', node: ScantorNode | null = null): void {
  formMode.value = mode
  formNode.value = node
  formOpen.value = true
}

function revealToken(result: NodeWithToken): void {
  joinNodeName.value = result.node.name
  join.value = result.join
  joinToken.value = result.token
  joinOpen.value = true
}

/** After a change: the canvas reads the overview again (the table follows the mutation's answer). */
function changed(): void {
  if (view.value === 'canvas') void overview.reload()
}

function onCreated(result: NodeWithToken): void {
  revealToken(result)
  changed()
}

function onSaved(node: ScantorNode): void {
  toast.add({ title: `Node ${node.name} saved`, color: 'success', icon: 'i-lucide-check' })
  changed()
}

function onAction(action: NodeAction, node: ScantorNode): void {
  switch (action) {
    case 'edit':
      return openForm('edit', node)
    case 'join':
      return void showJoin(node)
    case 'rotate':
      return void rotate(node)
    case 'revoke':
      return void revoke(node)
    case 'delete':
      return void remove(node)
  }
}

// ── controls of the canvas's cards ──────────────────────────────────────────

const overridesOpen = ref(false)
const overridesNode = shallowRef<ScantorNode | null>(null)
const allocateOpen = ref(false)
const allocateNode = shallowRef<ScantorNode | null>(null)

function openOverrides(node: ScantorNode): void {
  overridesNode.value = node
  overridesOpen.value = true
}

function onOverridesSaved(node: ScantorNode): void {
  toast.add({ title: `Daemon overrides of ${node.name} saved`, color: 'success', icon: 'i-lucide-check' })
  changed()
}

function openAllocate(node: ScantorNode): void {
  allocateNode.value = node
  allocateOpen.value = true
}

async function setCordon(node: ScantorNode, cordoned: boolean): Promise<void> {
  cordoning.value = new Set([...cordoning.value, node.id])
  try {
    await nodes.updateNode(node.id, { cordoned })
    toast.add({ title: cordoned ? `Node ${node.name} cordoned` : `Node ${node.name} no longer cordoned`, color: 'success', icon: 'i-lucide-check' })
    await overview.reload()
  } catch (error) {
    toast.add({
      title: cordoned ? `Node ${node.name} could not be cordoned` : `The cordon of node ${node.name} could not be lifted`,
      description: errorMessage(error),
      color: 'error',
      icon: 'i-lucide-circle-alert',
    })
  } finally {
    cordoning.value = new Set([...cordoning.value].filter((id) => id !== node.id))
  }
}

async function showJoin(node: ScantorNode): Promise<void> {
  joinNodeName.value = node.name
  joinToken.value = null
  join.value = null
  joinOpen.value = true
  try {
    join.value = await nodes.getNodeJoin(node.id)
  } catch (error) {
    joinOpen.value = false
    console.error('[nodes] loading the join command failed', error)
  }
}

async function rotate(node: ScantorNode): Promise<void> {
  const confirmed = await confirm({
    title: `Rotate the token of ${node.name}`,
    description: 'The current token stops working at once. Restart the node daemon with the new token; its workers are rescheduled if it stays away longer than the offline window.',
    confirmLabel: 'Rotate token',
    confirmColor: 'warning',
  })
  if (!confirmed) return
  try {
    revealToken(await nodes.rotateNodeToken(node.id))
    changed()
  } catch (error) {
    console.error('[nodes] rotating the token failed', error)
  }
}

async function revoke(node: ScantorNode): Promise<void> {
  const confirmed = await confirm({
    title: `Revoke the token of ${node.name}`,
    description: 'The node can no longer connect or pull images. Its workers are rescheduled on other nodes. Rotate the token to let it join again.',
    confirmLabel: 'Revoke token',
  })
  if (!confirmed) return
  try {
    await nodes.revokeNodeToken(node.id)
    toast.add({ title: `Token of ${node.name} revoked`, color: 'success', icon: 'i-lucide-check' })
    changed()
  } catch (error) {
    console.error('[nodes] revoking the token failed', error)
  }
}

async function remove(node: ScantorNode): Promise<void> {
  const confirmed = await confirm({
    title: `Delete node ${node.name}`,
    description: 'The node record is removed and its token revoked. Its workers are rescheduled on other nodes; the daemon removes its containers on its own.',
    confirmLabel: 'Delete node',
    typeToConfirm: node.name,
  })
  if (!confirmed) return
  try {
    await nodes.deleteNode(node.id)
    toast.add({ title: `Node ${node.name} deleted`, color: 'success', icon: 'i-lucide-check' })
    changed()
  } catch (error) {
    console.error('[nodes] deleting the node failed', error)
  }
}
</script>

<template>
  <UDashboardPanel id="admin-nodes">
    <template #header>
      <UDashboardNavbar title="Nodes">
        <template #leading>
          <SidebarCollapseButton />
        </template>
        <template #right>
          <RefreshButton :loading="refreshing" @click="refresh" />
          <UButton label="Add node" icon="i-lucide-plus" size="sm" @click="openForm('create')" />
        </template>
      </UDashboardNavbar>
      <UDashboardToolbar>
        <div class="flex w-full flex-wrap items-center justify-between gap-2">
          <UTabs v-model="view" :items="views" :content="false" size="sm" variant="link" aria-label="Node views" />
          <div v-if="view === 'table'" class="flex flex-wrap items-center gap-2">
            <USelect v-model="stateFilter" :items="STATE_ITEMS" aria-label="Filter by state" size="sm" class="w-36" />
            <UInput
              v-model="poolFilter"
              icon="i-lucide-filter"
              placeholder="Pool"
              aria-label="Filter by pool"
              size="sm"
              class="w-40 font-mono"
              :color="nodes.filterProblem.value ? 'error' : undefined"
              :highlight="Boolean(nodes.filterProblem.value)"
              :aria-invalid="Boolean(nodes.filterProblem.value)"
              :aria-describedby="nodes.filterProblem.value ? 'pool-filter-problem' : undefined"
            />
            <p v-if="nodes.filterProblem.value" id="pool-filter-problem" class="text-xs text-error" role="alert">{{ nodes.filterProblem.value }}</p>
          </div>
        </div>
      </UDashboardToolbar>
    </template>

    <template #body>
      <template v-if="view === 'canvas'">
        <UAlert
          v-if="overview.error.value"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          title="The node canvas could not be loaded"
          :description="errorMessage(overview.error.value)"
        />
        <div class="relative min-h-[32rem] flex-1 overflow-hidden rounded-lg border border-default bg-elevated/25">
          <NodeCanvas
            v-if="overview.overview.value"
            :overview="overview.overview.value"
            :cordoning="cordoning"
            @action="onAction"
            @cordon="setCordon"
            @overrides="openOverrides"
            @allocate="openAllocate"
            @allocation-saved="changed"
          />
          <p v-else-if="!overview.error.value" class="absolute inset-0 flex items-center justify-center gap-2 text-sm text-muted">
            <UIcon name="i-lucide-loader-circle" class="size-4 motion-safe:animate-spin" aria-hidden="true" />
            Loading the node canvas…
          </p>
        </div>
      </template>
      <template v-else>
        <UAlert
          v-if="nodes.error.value"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          title="Nodes could not be loaded"
          :description="errorMessage(nodes.error.value)"
        />
        <EmptyState
          v-if="nodes.loaded.value && nodes.nodes.value.length === 0 && stateFilter === ANY && !poolFilter"
          icon="i-lucide-server"
          title="No nodes yet"
          description="The built-in node appears after the orchestrator has started."
        />
        <NodeTable v-else :nodes="nodes.nodes.value" :loading="!nodes.loaded.value" @action="onAction" />
      </template>

      <NodeFormModal v-model:open="formOpen" :mode="formMode" :node="formNode" :actions="nodes" @created="onCreated" @saved="onSaved" />
      <NodeJoinModal v-model:open="joinOpen" :node-name="joinNodeName" :join="join" :token="joinToken" />
      <NodeDaemonOverridesModal v-model:open="overridesOpen" :node="overridesNode" :actions="nodes" @saved="onOverridesSaved" />
      <NodeAllocateScanModal v-model:open="allocateOpen" :node="allocateNode" @saved="changed" />
    </template>
  </UDashboardPanel>
</template>
