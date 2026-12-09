<script setup lang="ts">
import type { OptOutRequest } from '#shared/types/opt-outs'

// One opt-out request, read-only (docs/ui.md §5.27): opened by the row action and by `?request=<optOutRequestId>`, it
// reads the request (getOptOutRequest) and shows every field: the targets with their previews, what the visitor wrote,
// where the request came from, the decision and the opt-outs an approval created or matched (links to the opt-out
// list, from the request's `optOuts`). Everything the visitor wrote is text only. While the request is pending it
// offers "Approve opt-out request" and "Reject opt-out request", which the page opens in their own dialogs. The row it
// was opened from shows until the fresh copy arrives, but not once the read answered 404: then the dialog says the
// request is gone, offers no action and tells the page (`missing`), which drops the row.
const props = withDefaults(
  defineProps<{
    optOutRequestId: string | null
    /** the row the request was opened from, shown until the fresh copy arrives */
    initial?: OptOutRequest | null
  }>(),
  { initial: null },
)
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{
  approve: [request: OptOutRequest]
  reject: [request: OptOutRequest]
  /** the read of this request answered 404 */
  missing: [optOutRequestId: string]
}>()

const loadedId = computed(() => (open.value ? props.optOutRequestId : null))
const loaded = useOptOutRequest(loadedId)
const request = computed(() => shownOptOutRequest(props.optOutRequestId, loaded.request.value, props.initial, loaded.notFound.value))
const loadError = computed(() => (loaded.request.value ? null : loaded.error.value))
const linked = computed(() => (request.value ? linkedOptOuts(request.value) : []))

watch(
  () => loaded.notFound.value && loadedId.value,
  (id) => {
    if (id) emit('missing', id)
  },
)

const title = computed(() => (request.value ? `Opt-out request ${shortId(request.value.id)}` : 'Opt-out request'))

function text(value: string | null | undefined): string {
  return value ? stripEscapes(value) : ''
}

function cnameChain(preview: OptOutRequest['targets'][number]['preview']): string {
  return (preview?.cname ?? []).map(text).join(' → ')
}

function approve(): void {
  if (request.value) emit('approve', request.value)
}

function reject(): void {
  if (request.value) emit('reject', request.value)
}
</script>

<template>
  <UModal v-model:open="open" :title="title" :ui="{ content: 'sm:max-w-3xl' }" :content="dialogContent">
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <div class="space-y-4" data-testid="opt-out-request">
        <UAlert
          v-if="loadError && !request"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          :title="loadError.code === 'notFound' ? 'Opt-out request not found' : 'The opt-out request could not be loaded'"
          :description="loadError.code === 'notFound' ? 'It was deleted, or it expired after its retention period.' : errorMessage(loadError)"
        />
        <USkeleton v-else-if="!request" class="h-40 w-full" />

        <template v-if="request">
          <div class="flex flex-wrap items-center gap-2 text-sm">
            <StatusBadge kind="optOutRequest" :state="request.state" />
            <span class="text-muted">submitted <RelativeTime :value="request.createdAt" /></span>
            <IdChip :id="request.id" copy-label="Copy opt-out request id" />
          </div>

          <section class="space-y-1.5" aria-labelledby="opt-out-request-targets-heading">
            <h3 id="opt-out-request-targets-heading" class="section-label">Targets</h3>
            <ul class="divide-y divide-default rounded-md border border-default">
              <li v-for="target in request.targets" :key="`${target.kind} ${target.value}`" class="space-y-0.5 px-3 py-2">
                <div class="flex min-w-0 items-center gap-2">
                  <UBadge :label="optOutKindLabel(target.kind)" color="neutral" variant="soft" size="xs" class="shrink-0" />
                  <span class="font-mono text-xs break-all">{{ text(target.value) }}</span>
                </div>
                <p class="text-xs text-muted break-words">{{ previewText(target) }}</p>
                <p v-if="cnameTarget(target.preview)" class="text-xs text-warning">
                  alias of {{ cnameTarget(target.preview) }} (CNAME chain {{ cnameChain(target.preview) }})
                </p>
                <p v-if="masterHostText(target.preview)" class="text-xs text-error">{{ masterHostText(target.preview) }}</p>
              </li>
            </ul>
          </section>

          <section class="space-y-1.5" aria-labelledby="opt-out-request-visitor-heading">
            <h3 id="opt-out-request-visitor-heading" class="section-label">Submitted by</h3>
            <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
              <dt class="text-xs text-muted">Name</dt>
              <dd class="break-words">{{ text(request.name) || '–' }}</dd>
              <dt class="text-xs text-muted">Email</dt>
              <dd class="break-all">{{ text(request.email) || '–' }}</dd>
              <dt class="text-xs text-muted">Message</dt>
              <dd class="max-h-48 overflow-auto whitespace-pre-wrap break-words">{{ text(request.message) || '–' }}</dd>
              <dt class="text-xs text-muted">Client IP</dt>
              <dd class="font-mono text-xs">{{ request.clientIp }}</dd>
              <dt class="text-xs text-muted">Client network</dt>
              <dd class="font-mono text-xs">{{ request.clientNet }} · block {{ request.clientBlock }}</dd>
              <dt class="text-xs text-muted">User agent</dt>
              <dd class="font-mono text-xs break-all">{{ text(request.userAgent) || '–' }}</dd>
              <dt class="text-xs text-muted">Submitted</dt>
              <dd class="text-xs">{{ formatAbsoluteTime(request.createdAt) }}</dd>
            </dl>
          </section>

          <section class="space-y-1.5" aria-labelledby="opt-out-request-decision-heading">
            <h3 id="opt-out-request-decision-heading" class="section-label">Decision</h3>
            <p v-if="request.state === 'pending'" class="text-sm text-muted">Waiting for review. Until it is approved, scanning may continue.</p>
            <dl v-else class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
              <dt class="text-xs text-muted">Decided</dt>
              <dd class="flex flex-wrap items-center gap-1">
                <RelativeTime :value="request.decidedAt" />
                <span v-if="request.decidedBy" class="inline-flex items-center gap-1">
                  by <IdChip :id="request.decidedBy" :copy-label="`Copy id of admin ${request.decidedBy}`" />
                </span>
              </dd>
              <dt class="text-xs text-muted">Note</dt>
              <dd class="whitespace-pre-wrap break-words">{{ text(request.note) || '–' }}</dd>
              <template v-if="request.expiresAt">
                <dt class="text-xs text-muted">Kept until</dt>
                <dd><RelativeTime :value="request.expiresAt" /></dd>
              </template>
              <template v-if="request.state === 'approved'">
                <dt class="text-xs text-muted">Opt-outs</dt>
                <dd>
                  <!-- No @click closing the dialog: closing replaces the route and cancels the link's navigation; the link's
                       route has no `request`, so the dialog closes once it lands. -->
                  <ul v-if="linked.length > 0" class="space-y-0.5">
                    <li v-for="entry in linked" :key="entry.id" class="text-xs">
                      <NuxtLink v-if="entry.optOut" :to="optOutListLocation(entry.optOut)" class="font-mono text-primary hover:underline"
                        >{{ entry.optOut.kind }} {{ text(entry.optOut.value) }}</NuxtLink
                      >
                      <span v-else class="font-mono text-dimmed">{{ shortId(entry.id) }} (removed)</span>
                    </li>
                  </ul>
                  <span v-else class="text-dimmed">–</span>
                </dd>
              </template>
            </dl>
          </section>
        </template>
      </div>
    </template>
    <template v-if="request?.state === 'pending'" #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Reject opt-out request" icon="i-lucide-x" color="neutral" variant="outline" @click="reject" />
        <UButton label="Approve opt-out request" icon="i-lucide-check" @click="approve" />
      </div>
    </template>
  </UModal>
</template>
