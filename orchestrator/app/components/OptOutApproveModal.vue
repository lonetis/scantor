<script setup lang="ts">
import { OPT_OUT_NOTE_MAX_LENGTH } from '#shared/schemas/opt-outs'
import type { OptOutRequest, OptOutRequestTarget } from '#shared/types/opt-outs'
import type { OptOutCoverage } from '#shared/utils/opt-out-targets'
import type { ApproveChoice, ApproveRequestInput } from '~/utils/opt-outs'

// Approve an opt-out request (docs/ui.md §5.27, docs/api.md §4.25): a checkbox per target (all checked), for domains
// "Block the addresses of <domain>" (on, but off when the preview shows a CNAME chain that leaves the domain: its
// addresses may serve other sites), the preview of each target, a warning before a broad selection (more than 65 536
// IPv4 addresses, an IPv6 range shorter than /32, an AS number), whose approval then sends `confirm: true`, and a note.
// It opens with the copy it is handed (a list row up to 30 s old) and reads the request again (getOptOutRequest): the
// fresh previews replace the old ones, and a switch the admin did not change takes the fresh default. The body states
// every domain's switch, so the server stores what the dialog shows. A request that is gone (404, `missing`) or decided
// meanwhile cannot be approved. Approving blocks every worker of the master from the selected targets. Server issues
// appear under their target.
const props = defineProps<{
  request: OptOutRequest | null
  approve: (optOutRequestId: string, body: ApproveRequestInput) => Promise<OptOutRequest>
}>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{
  approved: [request: OptOutRequest]
  /** the read of this request answered 404 */
  missing: [optOutRequestId: string]
}>()

const loadedId = computed(() => (open.value ? (props.request?.id ?? null) : null))
const loaded = useOptOutRequest(loadedId)
/** The freshest copy: the one read when the dialog opened, else the one it was handed; none once it is gone. */
const current = computed(() => shownOptOutRequest(props.request?.id ?? null, loaded.request.value, props.request, loaded.notFound.value))
/** Not approvable: deleted or expired (404), or decided meanwhile. */
const unavailable = computed(() => {
  if (loaded.notFound.value) return 'The opt-out request no longer exists: it was deleted, or it expired after its retention period.'
  if (current.value && current.value.state !== 'pending') return 'The request was decided meanwhile; reload the list to see its state.'
  return null
})

const choices = ref<ApproveChoice[]>([])
/** The targets the choices were made from (their previews give the defaults the switches started with). */
const basis = shallowRef<readonly OptOutRequestTarget[]>([])
const note = ref('')
const saving = ref(false)
const error = ref<string | null>(null)
/** Server issues per target index. */
const targetErrors = ref<Record<number, string[]>>({})
/** The coverage of a 422 confirmationRequired answer: the server asks for a confirmation the UI did not count. */
const serverCoverage = shallowRef<OptOutCoverage | null>(null)

watch(
  [open, () => props.request?.id],
  ([isOpen]) => {
    const request = current.value
    if (!isOpen || !request) return
    choices.value = defaultApproveChoices(request.targets)
    basis.value = request.targets
    note.value = ''
    error.value = null
    targetErrors.value = {}
    serverCoverage.value = null
  },
  { immediate: true },
)

watch(
  () => loaded.request.value,
  (fresh) => {
    if (!fresh || !open.value || basis.value === fresh.targets) return
    choices.value = rebaseApproveChoices(basis.value, fresh.targets, choices.value)
    basis.value = fresh.targets
  },
)

watch(
  () => loaded.notFound.value && loadedId.value,
  (id) => {
    if (id) emit('missing', id)
  },
)

const targets = computed(() => current.value?.targets ?? [])
const selectedCount = computed(() => choices.value.filter((choice) => choice.selected).length)

const warnings = computed(() => {
  const selection = targets.value.flatMap((target, index) => {
    const choice = choices.value[index]
    if (!choice?.selected) return []
    return [{ kind: target.kind, value: target.value, blockAddresses: choice.blockAddresses, ipv4Addresses: target.preview?.ipv4Addresses ?? null }]
  })
  const own = coverageWarnings(selection)
  const server = serverCoverage.value ? coverageWarningsOf(serverCoverage.value) : []
  return [...new Set([...own, ...server])]
})

function label(index: number): string {
  const target = targets.value[index]!
  return `${target.kind} ${stripEscapes(target.value)}`
}

async function submit(): Promise<void> {
  const request = current.value
  if (!request || selectedCount.value === 0 || unavailable.value) return
  saving.value = true
  error.value = null
  targetErrors.value = {}
  // The warnings on screen are what the admin confirms.
  const { body, indexes } = approveRequestBody(request.targets, choices.value, { note: note.value, confirm: warnings.value.length > 0 })
  try {
    const approved = await props.approve(request.id, body)
    open.value = false
    emit('approved', approved)
  } catch (cause) {
    const apiError = toApiError(cause)
    if (apiError.code === 'confirmationRequired') {
      serverCoverage.value = coverageFromDetails(apiError.details) ?? { ipv4Addresses: 0, ipv6Prefixes: 0, asns: 1 }
      error.value = 'The selection is broad: check the warnings, then approve again to confirm.'
    } else if (apiError.code === 'invalidState') {
      error.value = 'The request was decided meanwhile; reload the list to see its state.'
    } else {
      const issues = errorIssues(apiError)
      const perTarget: Record<number, string[]> = {}
      const other: string[] = []
      for (const issue of issues) {
        const index = issueTargetIndex(issue.path, indexes)
        if (index === null) other.push(issue.path ? `${issue.path}: ${issue.message}` : issue.message)
        else (perTarget[index] ??= []).push(issue.message)
      }
      targetErrors.value = perTarget
      error.value = other.length > 0 ? other.join('; ') : issues.length > 0 ? null : errorMessage(apiError)
    }
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Approve opt-out request"
    description="Every worker of the master stops reaching the selected targets once the nodes apply the list."
    :ui="{ content: 'sm:max-w-2xl' }"
    :content="dialogContent"
  >
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <UAlert
        v-if="loaded.notFound.value"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        title="Opt-out request not found"
        :description="unavailable ?? undefined"
      />
      <form v-if="current" id="opt-out-approve-form" class="space-y-4" @submit.prevent="submit">
        <UAlert v-if="unavailable" color="warning" variant="subtle" icon="i-lucide-triangle-alert" :title="unavailable" />
        <ul class="divide-y divide-default rounded-md border border-default" aria-label="Targets to approve">
          <li v-for="(target, index) in current.targets" :key="`${target.kind} ${target.value}`" class="space-y-1.5 px-3 py-2">
            <UCheckbox
              v-if="choices[index]"
              v-model="choices[index].selected"
              :label="label(index)"
              :aria-label="label(index)"
              :ui="{ label: 'font-mono text-xs break-all' }"
            />
            <div class="ms-6 space-y-1">
              <p class="text-xs text-muted break-words">{{ previewText(target) }}</p>
              <p v-if="masterHostText(target.preview)" class="text-xs text-error">{{ masterHostText(target.preview) }}</p>
              <template v-if="target.kind === 'domain' && choices[index]">
                <USwitch
                  v-model="choices[index].blockAddresses"
                  :label="`Block the addresses of ${stripEscapes(target.value)}`"
                  :aria-label="`Block the addresses of ${stripEscapes(target.value)}`"
                  :disabled="!choices[index].selected"
                  size="sm"
                />
                <p v-if="cnameTarget(target.preview)" class="text-xs text-warning">
                  The domain is an alias of {{ cnameTarget(target.preview) }}; blocking its addresses may block other sites
                </p>
                <p v-else-if="!choices[index].blockAddresses" class="text-xs text-muted">Only DNS refuses the domain; its addresses stay reachable.</p>
              </template>
              <ul v-if="targetErrors[index]" class="text-xs text-error" role="alert">
                <li v-for="message in targetErrors[index]" :key="message">{{ message }}</li>
              </ul>
            </div>
          </li>
        </ul>
        <UAlert v-if="warnings.length > 0" color="warning" variant="subtle" icon="i-lucide-triangle-alert" title="Approving confirms a broad selection">
          <template #description>
            <ul class="list-inside list-disc">
              <li v-for="warning in warnings" :key="warning">{{ warning }}</li>
            </ul>
          </template>
        </UAlert>
        <UFormField label="Note" :hint="`optional, ≤ ${OPT_OUT_NOTE_MAX_LENGTH} characters`" help="Stored with the request and the opt-outs it creates.">
          <UTextarea v-model="note" :maxlength="OPT_OUT_NOTE_MAX_LENGTH" :rows="2" autoresize class="w-full" aria-label="Note" />
        </UFormField>
        <UAlert
          v-if="error"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          title="The opt-out request could not be approved"
          :description="error"
        />
      </form>
    </template>
    <template #footer>
      <div class="flex w-full items-center justify-between gap-2">
        <span class="text-xs text-muted">{{ selectedCount }} of {{ targets.length }} selected</span>
        <div class="flex gap-2">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
          <UButton
            type="submit"
            form="opt-out-approve-form"
            label="Approve opt-out request"
            icon="i-lucide-check"
            :loading="saving"
            :disabled="selectedCount === 0 || unavailable !== null"
          />
        </div>
      </div>
    </template>
  </UModal>
</template>
