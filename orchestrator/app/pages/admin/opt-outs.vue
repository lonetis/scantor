<script setup lang="ts">
import { refDebounced } from '@vueuse/core'
import type { OptOut, OptOutImportResult, OptOutRequest } from '#shared/types/opt-outs'
import type { OptOutRequestState, OptOutTargetKind } from '#shared/utils/enums'

// Opt-outs (docs/ui.md §5.27): the opt-out requests visitors submitted through the disclaimer page (review, approve,
// reject, delete, delete a client block's pending requests), the opt-out list (add, edit, remove, export as a download,
// import) and its enforcement on the nodes (the compiled blocklist, a refresh of domains and AS numbers, a check of one
// target). The tab lives in `?tab=`; `?request=<optOutRequestId>` opens one request. Each tab polls only while it is
// open: requests every 30 s, the list every 60 s, the enforcement every 15 s.
definePageMeta({ admin: true })
useHead({ title: 'Opt-outs · scantor' })

const route = useRoute()
const router = useRouter()
const toast = useToast()
const { confirm } = useConfirm()
const counts = useSidebarCounts()
const actions = useOptOutActions()

const SEARCH_DEBOUNCE_MS = 300

type Tab = 'requests' | 'list' | 'enforcement'
const tab = computed<Tab>({
  get: () => (route.query.tab === 'list' || route.query.tab === 'enforcement' ? route.query.tab : 'requests'),
  set: (value) => void router.replace({ query: { ...route.query, tab: value === 'requests' ? undefined : value } }),
})
const tabs = computed(() => [
  { label: 'Requests', value: 'requests', icon: 'i-lucide-inbox', badge: counts.pendingOptOutsLabel.value ?? undefined },
  { label: 'Opt-out list', value: 'list', icon: 'i-lucide-shield-ban' },
  { label: 'Enforcement', value: 'enforcement', icon: 'i-lucide-server' },
])

// ── requests ─────────────────────────────────────────────────────────────────

const stateFilter = ref<OptOutRequestState | typeof OPT_OUT_STATE_ANY>('pending')
const requestSearch = ref('')
const debouncedRequestSearch = refDebounced(requestSearch, SEARCH_DEBOUNCE_MS)
const requests = useOptOutRequests(() => ({ state: stateFilter.value === OPT_OUT_STATE_ANY ? null : stateFilter.value, q: debouncedRequestSearch.value }), {
  enabled: () => tab.value === 'requests',
})
const requestsEmpty = computed(() => {
  if (requestSearch.value.trim()) return 'No opt-out requests match.'
  return stateFilter.value === 'pending' ? 'No opt-out requests wait for review.' : 'No opt-out requests match.'
})

/** `?request=<id>` opens the request modal. */
const viewedRequestId = computed(() => {
  const value = route.query.request
  return typeof value === 'string' && isUuid(value) ? value.toLowerCase() : null
})
const viewedInitial = shallowRef<OptOutRequest | null>(null)
const requestModalOpen = computed({
  get: () => viewedRequestId.value !== null,
  set: (value) => {
    if (!value) void router.replace({ query: { ...route.query, request: undefined } })
  },
})

function viewRequest(request: OptOutRequest): void {
  viewedInitial.value = request
  void router.replace({ query: { ...route.query, tab: undefined, request: request.id } })
}

const approveRequest = shallowRef<OptOutRequest | null>(null)
const approveOpen = ref(false)
const rejectRequest = shallowRef<OptOutRequest | null>(null)
const rejectOpen = ref(false)

function openApprove(request: OptOutRequest): void {
  requestModalOpen.value = false
  approveRequest.value = request
  approveOpen.value = true
}

function openReject(request: OptOutRequest): void {
  requestModalOpen.value = false
  rejectRequest.value = request
  rejectOpen.value = true
}

function afterDecision(): void {
  void counts.refresh()
}

/** A dialog's read of a request answered 404: it was deleted or expired since the list was read. */
function onRequestMissing(optOutRequestId: string): void {
  requests.drop(optOutRequestId)
  afterDecision()
}

function onApproved(request: OptOutRequest): void {
  requests.update(request)
  afterDecision()
  toast.add({
    title: 'Opt-out request approved',
    description: `${plural(request.optOutIds.length, 'opt-out')} in the list; the nodes apply it with the next compile.`,
    color: 'success',
    icon: 'i-lucide-check',
  })
}

function onRejected(request: OptOutRequest): void {
  requests.update(request)
  afterDecision()
  toast.add({ title: 'Opt-out request rejected', color: 'success', icon: 'i-lucide-check' })
}

function failed(title: string, cause: unknown): void {
  const apiError = toApiError(cause)
  toast.add({ title, description: apiError.message, color: 'error', icon: 'i-lucide-circle-alert' })
}

async function deleteRequest(request: OptOutRequest): Promise<void> {
  const confirmed = await confirm({
    title: 'Delete opt-out request',
    description: "Deletes the request and the submitter's data; opt-outs it created stay.",
    confirmLabel: 'Delete opt-out request',
    confirmColor: 'error',
  })
  if (!confirmed) return
  try {
    await actions.deleteRequest(request.id)
    requests.drop(request.id)
    afterDecision()
    toast.add({ title: 'Opt-out request deleted', color: 'success', icon: 'i-lucide-trash-2' })
  } catch (cause) {
    failed('The opt-out request could not be deleted', cause)
  }
}

async function deleteBlock(request: OptOutRequest): Promise<void> {
  const block = request.clientBlock
  let count: { count: number; capped: boolean }
  try {
    count = await actions.countPendingOfBlock(block)
  } catch (cause) {
    failed('The pending requests could not be counted', cause)
    return
  }
  const amount = count.capped ? `More than ${formatCount(count.count)} pending requests` : plural(count.count, 'pending request')
  const confirmed = await confirm({
    title: `Delete pending requests from ${block}`,
    description: `${amount} of ${block} and their submitters' data are deleted. Decided requests and opt-outs stay.`,
    confirmLabel: 'Delete pending requests',
    confirmColor: 'error',
  })
  if (!confirmed) return
  let deleted: number
  try {
    deleted = await actions.deleteRequestsOfBlock(block)
  } catch (cause) {
    failed('The pending requests could not be deleted', cause)
    return
  }
  afterDecision()
  toast.add({ title: `${plural(deleted, 'pending request')} of ${block} deleted`, color: 'success', icon: 'i-lucide-trash-2' })
  try {
    await requests.refresh()
  } catch (cause) {
    failed('The list of requests could not be reloaded', cause)
  }
}

// ── the opt-out list ─────────────────────────────────────────────────────────

const kindFilter = ref<OptOutTargetKind | typeof OPT_OUT_KIND_ANY>(OPT_OUT_KIND_ANY)
const listSearch = ref('')
const debouncedListSearch = refDebounced(listSearch, SEARCH_DEBOUNCE_MS)
const optOuts = useOptOutList(() => ({ kind: kindFilter.value === OPT_OUT_KIND_ANY ? null : kindFilter.value, q: debouncedListSearch.value }), {
  enabled: () => tab.value === 'list',
})
// `?q=` (the links of an approved request) searches the list once, then leaves the URL.
watch(
  () => route.query.q,
  (value) => {
    if (typeof value !== 'string') return
    kindFilter.value = OPT_OUT_KIND_ANY
    listSearch.value = value
    void router.replace({ query: { ...route.query, q: undefined } })
  },
  { immediate: true },
)

const formOpen = ref(false)
const formMode = ref<'create' | 'edit'>('create')
const formOptOut = shallowRef<OptOut | null>(null)
const removing = ref<string | null>(null)

function openForm(mode: 'create' | 'edit', optOut: OptOut | null = null): void {
  formMode.value = mode
  formOptOut.value = optOut
  formOpen.value = true
}

function onCreated(created: OptOut[]): void {
  for (const optOut of created) optOuts.add(optOut)
  toast.add({
    title: created.length === 1 ? `Opt-out ${stripEscapes(created[0]!.value)} added` : `${plural(created.length, 'opt-out')} added`,
    description: 'The nodes apply it with the next compile.',
    color: 'success',
    icon: 'i-lucide-check',
  })
}

function onSaved(optOut: OptOut): void {
  optOuts.replace(optOut)
  toast.add({ title: `Opt-out ${stripEscapes(optOut.value)} saved`, color: 'success', icon: 'i-lucide-check' })
}

// The export is a download (anchors with `download`, docs/ui.md §8); an import shows the opt-out list afterwards.
const exportItems = [
  { label: 'JSON export file', icon: 'i-lucide-file-json', href: actions.exportUrl('json'), download: '', external: true },
  { label: 'Text, one value per line', icon: 'i-lucide-file-text', href: actions.exportUrl('text'), download: '', external: true },
]
const importOpen = ref(false)

function onImported(result: OptOutImportResult): void {
  const counts = `${formatCount(result.created)} created, ${formatCount(result.updated)} updated, ${formatCount(result.unchanged)} unchanged`
  toast.add({
    title: 'Opt-outs imported',
    description: result.created + result.updated > 0 ? `${counts}; the nodes apply them with the next compile.` : `${counts}.`,
    color: 'success',
    icon: 'i-lucide-check',
  })
  if (tab.value !== 'list') tab.value = 'list'
  else optOuts.refresh().catch((cause: unknown) => console.error('[opt-outs] reloading the list failed', cause))
}

async function removeOptOut(optOut: OptOut): Promise<void> {
  removing.value = optOut.id
  try {
    await actions.remove(optOut.id)
    optOuts.drop(optOut.id)
    toast.add({ title: `Opt-out ${stripEscapes(optOut.value)} removed`, color: 'success', icon: 'i-lucide-trash-2' })
  } catch (cause) {
    failed('The opt-out could not be removed', cause)
  } finally {
    removing.value = null
  }
}

// ── enforcement ──────────────────────────────────────────────────────────────

const blocklist = useOptOutBlocklist({ enabled: () => tab.value === 'enforcement' })

// ── navbar ───────────────────────────────────────────────────────────────────

const refreshing = computed(() => {
  if (tab.value === 'requests') return requests.loading.value || requests.refreshing.value
  if (tab.value === 'list') return optOuts.loading.value || optOuts.refreshing.value
  return blocklist.refreshing.value
})

async function refresh(): Promise<void> {
  void counts.refresh()
  try {
    if (tab.value === 'requests') await requests.refresh()
    else if (tab.value === 'list') await optOuts.refresh()
    else await blocklist.refresh()
  } catch (cause) {
    console.error('[opt-outs] refreshing failed', cause)
  }
}
</script>

<template>
  <UDashboardPanel id="admin-opt-outs">
    <template #header>
      <UDashboardNavbar title="Opt-outs">
        <template #leading>
          <SidebarCollapseButton />
        </template>
        <template #right>
          <RefreshButton :loading="refreshing" @click="refresh" />
          <UDropdownMenu :items="exportItems" :content="{ align: 'end' }">
            <UButton label="Export opt-outs" icon="i-lucide-download" trailing-icon="i-lucide-chevron-down" size="sm" color="neutral" variant="outline" />
          </UDropdownMenu>
          <UButton label="Import opt-outs" icon="i-lucide-upload" size="sm" color="neutral" variant="outline" @click="importOpen = true" />
          <UButton label="Add opt-out" icon="i-lucide-plus" size="sm" @click="openForm('create')" />
        </template>
      </UDashboardNavbar>
      <UDashboardToolbar>
        <div class="flex w-full flex-wrap items-center justify-between gap-2">
          <UTabs v-model="tab" :items="tabs" :content="false" size="sm" variant="link" aria-label="Opt-out tabs" />
          <div v-if="tab === 'requests'" class="flex flex-wrap items-center gap-2">
            <USelect v-model="stateFilter" :items="[...OPT_OUT_REQUEST_STATE_ITEMS]" aria-label="Filter by state" size="sm" class="w-36" />
            <UInput
              v-model="requestSearch"
              icon="i-lucide-search"
              placeholder="Target, name or email"
              aria-label="Search opt-out requests"
              size="sm"
              class="w-64"
            />
          </div>
          <div v-else-if="tab === 'list'" class="flex flex-wrap items-center gap-2">
            <USelect v-model="kindFilter" :items="[...OPT_OUT_KIND_ITEMS]" aria-label="Filter by kind" size="sm" class="w-36" />
            <UInput v-model="listSearch" icon="i-lucide-search" placeholder="Value or note" aria-label="Search opt-outs" size="sm" class="w-64" />
          </div>
        </div>
      </UDashboardToolbar>
    </template>

    <template #body>
      <template v-if="tab === 'requests'">
        <p class="max-w-3xl text-sm text-muted">
          Visitors of the disclaimer page request opt-outs through its form. Approving a request adds its targets to the opt-out list, which every node
          enforces; what visitors wrote is shown as text.
        </p>
        <UAlert
          v-if="requests.error.value"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          title="Opt-out requests could not be loaded"
          :description="errorMessage(requests.error.value)"
        />
        <OptOutRequestTable
          :requests="requests.items.value"
          :loading="requests.loading.value && !requests.loaded.value"
          :empty="requestsEmpty"
          @view="viewRequest"
          @approve="openApprove"
          @reject="openReject"
          @delete="deleteRequest"
          @delete-block="deleteBlock"
        />
        <LoadMoreButton :has-more="requests.hasMore.value" :loading="requests.loading.value" @load="requests.loadMore()" />
      </template>

      <template v-else-if="tab === 'list'">
        <p class="max-w-3xl text-sm text-muted">
          Every worker of the master is kept from the opt-outs: the nodes reject their addresses and the node resolvers refuse their domains. Domains and AS
          numbers are resolved once a day.
        </p>
        <UAlert
          v-if="optOuts.error.value"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          title="Opt-outs could not be loaded"
          :description="errorMessage(optOuts.error.value)"
        />
        <OptOutTable
          :opt-outs="optOuts.items.value"
          :loading="optOuts.loading.value && !optOuts.loaded.value"
          :removing="removing"
          @edit="openForm('edit', $event)"
          @remove="removeOptOut"
        />
        <LoadMoreButton :has-more="optOuts.hasMore.value" :loading="optOuts.loading.value" @load="optOuts.loadMore()" />
      </template>

      <OptOutEnforcement v-else :blocklist="blocklist.blocklist.value" :error="blocklist.error.value" :actions="actions" @changed="blocklist.refresh()" />

      <OptOutRequestModal
        v-model:open="requestModalOpen"
        :opt-out-request-id="viewedRequestId"
        :initial="viewedInitial"
        @approve="openApprove"
        @reject="openReject"
        @missing="onRequestMissing"
      />
      <OptOutApproveModal v-model:open="approveOpen" :request="approveRequest" :approve="actions.approve" @approved="onApproved" @missing="onRequestMissing" />
      <OptOutRejectModal v-model:open="rejectOpen" :request="rejectRequest" :reject="actions.reject" @rejected="onRejected" />
      <OptOutFormModal
        v-model:open="formOpen"
        :mode="formMode"
        :opt-out="formOptOut"
        :create="actions.create"
        :update="actions.update"
        @created="onCreated"
        @saved="onSaved"
      />
      <OptOutImportModal v-model:open="importOpen" :import-opt-outs="actions.importList" @imported="onImported" />
    </template>
  </UDashboardPanel>
</template>
