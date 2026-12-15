<script setup lang="ts">
import { Handle, Panel, Position, VueFlow, useVueFlow, type Edge, type Node as FlowNode, type NodeChange, type ViewportTransform } from '@vue-flow/core'
import { Background } from '@vue-flow/background'
import { MiniMap } from '@vue-flow/minimap'
import '@vue-flow/core/dist/style.css'
import type { NodeOverview, ScantorNode } from '#shared/types/nodes'

// The node canvas of /admin/nodes (docs/ui.md §5.15), drawn with vue-flow: the master card holding the built-in node's
// card (a child node), a card per remote node with an edge from the master, a dot background, zoom and arrange
// controls, a legend of the worker chips and, from six cards on, a minimap. Cards can be dragged; their positions and
// the viewport are kept per browser (UI preference `nodeCanvas`), a card without a position takes a free slot of the
// auto layout (never another card's), and "Arrange nodes" returns to the auto layout. Nothing is connectable,
// selectable or deletable; every card is a focusable group named by its aria-label. The controls of the cards are
// passed on to the page, which handles them as the table's (`cordoning`: the nodes whose cordon changes).
const props = withDefaults(defineProps<{ overview: NodeOverview; cordoning?: ReadonlySet<string> }>(), { cordoning: () => new Set<string>() })

const emit = defineEmits<{
  action: [action: NodeAction, node: ScantorNode]
  cordon: [node: ScantorNode, cordoned: boolean]
  overrides: [node: ScantorNode]
  allocate: [node: ScantorNode]
  allocationSaved: []
}>()

const FLOW_ID = 'scantor-node-canvas'
const FIT_VIEW = { padding: 0.12, maxZoom: 1, duration: 300 }
const ZOOM_STEP = { duration: 200 }
/** The minimap appears from this many cards on (the master and the remote nodes). */
const MINIMAP_FROM_CARDS = 6

const { fitView, zoomIn, zoomOut, getNodes, getViewport } = useVueFlow(FLOW_ID)
const prefs = useUiPrefs()
const stored = prefs.getNodeCanvas()

const builtIn = computed(() => props.overview.nodes.find((entry) => entry.node.builtIn) ?? null)
const remote = computed(() => props.overview.nodes.filter((entry) => !entry.node.builtIn))
/** The cards that sit on the canvas itself; the built-in node's card moves with the master's. */
const topIds = computed(() => [MASTER_CANVAS_ID, ...remote.value.map((entry) => entry.node.id)])

/**
 * The cards' sizes as vue-flow measured them, read when a layout is computed. Nothing reactive may depend on this
 * object: every update of the nodes would recompute it, and the nodes again.
 */
function measuredSizes(): Record<string, CanvasSize> {
  return Object.fromEntries(
    getNodes.value.filter((node) => node.dimensions.width > 0).map((node) => [node.id, { width: node.dimensions.width, height: node.dimensions.height }]),
  )
}

function layoutInput(): CanvasLayoutInput {
  return { builtInId: builtIn.value?.node.id ?? null, remoteIds: remote.value.map((entry) => entry.node.id), sizes: measuredSizes() }
}

function autoLayout(): CanvasLayout {
  return canvasLayout(layoutInput())
}

/** The built-in node card's height, the room the master card keeps for it (a number, so equal values do not re-render). */
const builtInHeight = computed(() => {
  const id = builtIn.value?.node.id
  if (!id) return 0
  const height = getNodes.value.find((node) => node.id === id)?.dimensions.height ?? 0
  return height > 0 ? height : CANVAS_GEOMETRY.estimatedCardHeight
})

/** Where the top-level cards are: stored or dragged positions, else the auto layout's (follows drags as they happen). */
const positions = ref<Record<string, CanvasPosition>>({ ...stored.positions })
/** Cards the auto layout placed since the page opened (they are laid out again once their sizes are measured). */
const autoPlaced = new Set<string>()
let initialized = false

/**
 * Positions for the top-level cards of `ids`, clear of the other cards' positions: their auto layout slots where those
 * are free, else free slots of its grid (a node added since the canvas was laid out or the positions were stored).
 */
function placeCards(ids: ReadonlySet<string>): Record<string, CanvasPosition> {
  const positioned = mergeCanvasPositions(
    topIds.value.filter((id) => !ids.has(id)),
    positions.value,
    {},
  )
  return placeCanvasCards({ ...layoutInput(), missing: topIds.value.filter((id) => ids.has(id)), positioned })
}

watch(
  () => topIds.value.join(','),
  () => {
    const missing = topIds.value.filter((id) => !Object.hasOwn(positions.value, id))
    if (missing.length === 0) return
    positions.value = { ...positions.value, ...placeCards(new Set(missing)) }
    for (const id of missing) autoPlaced.add(id)
  },
  { immediate: true },
)

/** A copy, so vue-flow never holds (or changes) an object of the positions map. */
function positionOf(id: string): CanvasPosition {
  const position = positions.value[id]
  return position ? { x: position.x, y: position.y } : { x: 0, y: 0 }
}

// The cards' data objects change only with the overview, so a drag (which moves positions) re-renders no card.
const masterData = computed(() => ({ reserveHeight: builtInHeight.value }))
const cardData = computed(() => new Map(props.overview.nodes.map((entry) => [entry.node.id, { entry }])))

const flowNodes = computed<FlowNode[]>(() => {
  const entry = builtIn.value
  const nodes: FlowNode[] = [
    {
      id: MASTER_CANVAS_ID,
      type: 'master',
      position: positionOf(MASTER_CANVAS_ID),
      ariaLabel: masterCanvasLabel(props.overview.master),
      deletable: false,
      data: masterData.value,
    },
  ]
  if (entry) {
    nodes.push({
      id: entry.node.id,
      type: 'card',
      parentNode: MASTER_CANVAS_ID,
      position: builtInCardPosition(),
      // It moves with the master. vue-flow turns pointer events off for a node that is neither draggable nor
      // selectable; the card's links and tooltips need them (a drag on the card pans the canvas).
      draggable: false,
      style: { pointerEvents: 'all' },
      deletable: false,
      ariaLabel: canvasNodeLabel(entry.node),
      data: cardData.value.get(entry.node.id),
    })
  }
  for (const item of remote.value) {
    nodes.push({
      id: item.node.id,
      type: 'card',
      position: positionOf(item.node.id),
      deletable: false,
      ariaLabel: canvasNodeLabel(item.node),
      data: cardData.value.get(item.node.id),
    })
  }
  return nodes
})

const EDGE_LABEL_STYLE = { fill: 'var(--ui-text-muted)', fontSize: '11px', fontVariantNumeric: 'tabular-nums' }
const EDGE_LABEL_BG_STYLE = { fill: 'var(--ui-bg)', stroke: 'var(--ui-border)', strokeWidth: 1 }

const flowEdges = computed<Edge[]>(() =>
  canvasEdges(props.overview.nodes).map((edge) => ({
    ...edge,
    type: 'default',
    selectable: false,
    focusable: false,
    deletable: false,
    updatable: false,
    labelStyle: EDGE_LABEL_STYLE,
    labelBgStyle: EDGE_LABEL_BG_STYLE,
    labelBgPadding: [6, 3] as [number, number],
    labelBgBorderRadius: 4,
  })),
)

const showMiniMap = computed(() => topIds.value.length >= MINIMAP_FROM_CARDS)

const LEGEND_STATES = ['running', 'starting', 'draining', 'backoff'] as const
const legend = LEGEND_STATES.map((state) => ({ state, color: statusMeta('worker', state).color }))

/** Keeps the positions of the top-level cards that were stored, dragged or laid out. */
function persistPositions(): void {
  autoPlaced.clear()
  prefs.setNodeCanvasPositions(mergeCanvasPositions(topIds.value, positions.value, {}))
}

function onNodesChange(changes: NodeChange[]): void {
  const top = new Set(topIds.value)
  let next: Record<string, CanvasPosition> | null = null
  let settled = false
  for (const change of changes) {
    if (change.type !== 'position' || !top.has(change.id)) continue
    if (change.position) {
      next ??= { ...positions.value }
      next[change.id] = { x: Math.round(change.position.x), y: Math.round(change.position.y) }
    }
    if (change.dragging === false) settled = true
  }
  if (next) positions.value = next
  if (settled) persistPositions()
}

async function onNodesInitialized(): Promise<void> {
  if (initialized) return
  initialized = true
  // The auto layout ran with estimated heights; place those cards again with the measured ones.
  if (autoPlaced.size > 0) positions.value = { ...positions.value, ...placeCards(autoPlaced) }
  if (!stored.viewport) {
    await nextTick()
    await fitView(FIT_VIEW)
  }
}

/** A pan or zoom by the user (vue-flow reports only those) is kept for the next visit. */
function onViewportChangeEnd(viewport: ViewportTransform): void {
  prefs.setNodeCanvasViewport(viewport)
}

async function zoom(direction: 'in' | 'out'): Promise<void> {
  await (direction === 'in' ? zoomIn(ZOOM_STEP) : zoomOut(ZOOM_STEP))
  prefs.setNodeCanvasViewport(getViewport())
}

/** Fits the cards and forgets the stored viewport, so the next visit fits them too (also when nodes were added). */
async function fit(): Promise<void> {
  prefs.setNodeCanvasViewport(null)
  await fitView(FIT_VIEW)
}

/** Back to the auto layout: every card moves, the stored positions and viewport are dropped. */
async function arrange(): Promise<void> {
  positions.value = mergeCanvasPositions(topIds.value, {}, autoLayout().positions)
  for (const id of topIds.value) autoPlaced.add(id)
  prefs.setNodeCanvasPositions({})
  await nextTick()
  await fit()
}
</script>

<template>
  <div class="node-canvas absolute inset-0" data-testid="node-canvas">
    <VueFlow
      :id="FLOW_ID"
      :nodes="flowNodes"
      :edges="flowEdges"
      :default-viewport="stored.viewport ?? { x: 0, y: 0, zoom: 1 }"
      :min-zoom="0.15"
      :max-zoom="1.5"
      :nodes-connectable="false"
      :elements-selectable="false"
      :edges-focusable="false"
      :edges-updatable="false"
      :nodes-focusable="true"
      :disable-keyboard-a11y="true"
      :delete-key-code="null"
      :selection-key-code="null"
      :multi-selection-key-code="null"
      :zoom-on-double-click="false"
      @nodes-change="onNodesChange"
      @nodes-initialized="onNodesInitialized"
      @viewport-change-end="onViewportChangeEnd"
    >
      <template #node-master="{ data }">
        <NodeCanvasMasterCard
          :master="overview.master"
          :pending="overview.pending"
          :status-interval-ms="overview.statusIntervalMs"
          :has-built-in="builtIn !== null"
          :reserve-height="data.reserveHeight"
        />
        <Handle type="source" :position="Position.Right" :connectable="false" class="opacity-0" />
      </template>
      <template #node-card="{ data }">
        <NodeCanvasNodeCard
          :entry="data.entry"
          :cordon-pending="cordoning.has(data.entry.node.id)"
          @action="(action, node) => emit('action', action, node)"
          @cordon="(node, cordoned) => emit('cordon', node, cordoned)"
          @overrides="(node) => emit('overrides', node)"
          @allocate="(node) => emit('allocate', node)"
          @allocation-saved="emit('allocationSaved')"
        />
        <Handle v-if="!data.entry.node.builtIn" type="target" :position="Position.Left" :connectable="false" class="opacity-0" />
      </template>

      <Background :gap="24" :size="1.25" pattern-color="currentColor" class="text-(--ui-border-accented)" />

      <Panel position="top-right" class="flex items-center gap-0.5 rounded-lg border border-default bg-default/90 p-1 shadow-sm backdrop-blur">
        <UTooltip text="Zoom in">
          <UButton icon="i-lucide-zoom-in" color="neutral" variant="ghost" size="xs" aria-label="Zoom in" @click="zoom('in')" />
        </UTooltip>
        <UTooltip text="Zoom out">
          <UButton icon="i-lucide-zoom-out" color="neutral" variant="ghost" size="xs" aria-label="Zoom out" @click="zoom('out')" />
        </UTooltip>
        <UTooltip text="Fit view">
          <UButton icon="i-lucide-maximize" color="neutral" variant="ghost" size="xs" aria-label="Fit view" @click="fit" />
        </UTooltip>
        <span class="mx-0.5 h-4 w-px bg-accented" aria-hidden="true" />
        <UTooltip text="Arrange nodes">
          <UButton icon="i-lucide-layout-grid" color="neutral" variant="ghost" size="xs" aria-label="Arrange nodes" @click="arrange" />
        </UTooltip>
      </Panel>

      <Panel position="bottom-left" class="rounded-lg border border-default bg-default/90 px-2.5 py-1.5 shadow-sm backdrop-blur">
        <ul class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted" aria-label="Legend of the worker chips">
          <li class="flex items-center gap-1"><span class="size-2.5 rounded-[3px] bg-(--ui-text-dimmed)" aria-hidden="true" />runner</li>
          <li class="flex items-center gap-1"><span class="size-2.5 rounded-full bg-(--ui-text-dimmed)" aria-hidden="true" />scheduler</li>
          <li v-for="item in legend" :key="item.state" class="flex items-center gap-1">
            <span class="size-2 rounded-full" :class="STATUS_BG_CLASS[item.color]" aria-hidden="true" />{{ item.state }}
          </li>
        </ul>
      </Panel>

      <MiniMap
        v-if="showMiniMap"
        pannable
        zoomable
        position="bottom-right"
        aria-label="Overview of the node canvas"
        :node-border-radius="12"
        class="overflow-hidden rounded-lg border border-default bg-default shadow-sm"
      />
    </VueFlow>
  </div>
</template>
