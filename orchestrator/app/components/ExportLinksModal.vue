<script setup lang="ts">
import type { ExportLinks } from '#shared/types/export-links'
import type { Export } from '#shared/types/exports'

// The download links of a ready parquet export (docs/ui.md §5.13.6): its facts, the secrecy warning and the copyable
// wget, aria2c, verify, DuckDB and scantor commands of getExportLinks, read each time the dialog opens and kept only
// while it is open (they are a secret bound to the signed-in user). The links always name the public URL, so the
// dialog is available through the tunnel URL too and says where the commands work there; only "Download export
// manifest" follows a presigned link and is disabled without the downloads feature. "Revoke links" asks first, makes
// every link of the export stop working (also those other members hold) and shows the new ones. Open it through
// useExports().openLinks (useOverlay) or mount it with `v-if` and `v-model:open`; it emits `close`.
const props = defineProps<{
  item: Export
}>()

const open = defineModel<boolean>('open', { default: true })
const emit = defineEmits<{ close: [] }>()

const exports = useExports(() => props.item.scanId)
const { features, isTunnel, publicUrl, loadInfo } = useInstance()
const { confirm } = useConfirm()
const toast = useToast()

const links = shallowRef<ExportLinks | null>(null)
const loadError = shallowRef<ApiError | null>(null)
const revoking = ref(false)
const downloading = ref(false)

const blocks = computed(() => (links.value ? exportCommandBlocks(links.value) : []))
/**
 * The count and size of the listed files: from the links once they arrived, the export's summary before (its
 * `listedBytes`, never `bytes`, which also counts the unlisted entries).
 */
const files = computed(() => links.value?.files ?? { listed: props.item.parquet?.files.listed ?? 0, bytes: props.item.parquet?.files.listedBytes ?? 0 })
const unlisted = computed(() => props.item.parquet?.files.unlisted ?? 0)

/** Counts the reads and closes: an answer that arrives after a newer read or after the dialog closed is dropped. */
let epoch = 0

async function load(): Promise<void> {
  const started = ++epoch
  try {
    const result = await exports.links(props.item)
    if (started !== epoch) return
    links.value = result
    loadError.value = null
  } catch (cause) {
    if (started !== epoch) return
    links.value = null
    loadError.value = toApiError(cause)
  }
}

watch(
  open,
  (value) => {
    if (!value) {
      epoch++
      links.value = null
      return
    }
    load().catch((error: unknown) => console.error('[exports] loading the download links failed', error))
    // isTunnel and the public URL of the hint come from the instance info.
    loadInfo().catch((error: unknown) => console.error('[exports] loading instance info failed', error))
  },
  { immediate: true },
)

function finish(): void {
  open.value = false
  emit('close')
}

async function downloadManifest(): Promise<void> {
  downloading.value = true
  try {
    await exports.downloadManifest(props.item)
  } catch (cause) {
    // The API wrapper already showed the error as a toast.
    console.error('[exports] reading the export manifest link failed', cause)
  } finally {
    downloading.value = false
  }
}

async function revoke(): Promise<void> {
  const confirmed = await confirm({ title: 'Revoke links?', description: EXPORT_LINKS_REVOKE_TEXT, confirmLabel: 'Revoke links' })
  if (!confirmed) return
  revoking.value = true
  try {
    await exports.revokeLinks(props.item)
    await load()
    toast.add({ title: 'Links revoked', color: 'success', icon: 'i-lucide-link-2-off' })
  } catch (cause) {
    // The API wrapper already showed the error as a toast.
    console.error('[exports] revoking the download links failed', cause)
  } finally {
    revoking.value = false
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="`Download links of parquet export ${shortId(item.id)}`"
    description="Download the tables and every listed file of this export with wget, aria2c or the scantor CLI."
    :ui="{ content: 'sm:max-w-2xl' }"
    :content="dialogContent"
  >
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" @click="finish" />
    </template>
    <template #body>
      <div class="space-y-4">
        <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
          <dt class="text-xs text-muted">Rows</dt>
          <dd class="tabular-nums">{{ formatCount(item.rows) }}</dd>
          <dt class="text-xs text-muted">Parts</dt>
          <dd class="tabular-nums">{{ formatCount(links?.parts ?? item.parquet?.parts ?? 0) }}</dd>
          <dt class="text-xs text-muted">Tables and lists</dt>
          <dd><BytesText :bytes="item.bytes" /></dd>
          <dt class="text-xs text-muted">Files</dt>
          <dd>
            <span class="tabular-nums">{{ formatCount(files.listed) }}</span>
            <span class="text-muted"> · </span>
            <BytesText :bytes="files.bytes" />
            <span v-if="unlisted > 0" class="text-xs text-dimmed"> · {{ formatCount(unlisted) }} not in the download lists</span>
          </dd>
          <dt class="text-xs text-muted">Expires</dt>
          <dd><RelativeTime :value="links?.expiresAt ?? item.expiresAt" /></dd>
          <template v-if="links">
            <dt class="text-xs text-muted">SHA256SUMS</dt>
            <dd><IdChip :id="links.sums.sha256" copy-label="Copy SHA-256 of SHA256SUMS" /></dd>
          </template>
        </dl>

        <UAlert color="warning" variant="subtle" icon="i-lucide-triangle-alert" title="Keep these commands secret" :description="EXPORT_LINKS_WARNING" />
        <p v-if="isTunnel" data-testid="export-links-tunnel-hint" class="text-xs text-muted">{{ exportLinksTunnelText(publicUrl) }}</p>

        <UAlert
          v-if="loadError"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          title="The download links could not be loaded"
          :description="errorMessage(loadError)"
        />
        <USkeleton v-else-if="!links" class="h-40 w-full" />
        <div v-for="block in blocks" :key="block.key" class="space-y-1">
          <p class="section-label">{{ block.title }}</p>
          <CodeBlock :code="block.code" :copy-label="block.copyLabel" :label="block.title" wrap />
        </div>
      </div>
    </template>
    <template #footer>
      <div class="flex w-full flex-wrap justify-between gap-2">
        <UButton label="Revoke links" icon="i-lucide-link-2-off" color="error" variant="outline" :loading="revoking" @click="revoke" />
        <div class="flex flex-wrap gap-2">
          <UTooltip :text="downloadsUnavailableText(publicUrl)" :disabled="features.downloads">
            <span>
              <UButton
                label="Download export manifest"
                icon="i-lucide-file-json"
                color="neutral"
                variant="outline"
                :loading="downloading"
                :disabled="!features.downloads"
                @click="downloadManifest"
              />
            </span>
          </UTooltip>
          <UButton label="Close" color="neutral" variant="ghost" @click="finish" />
        </div>
      </div>
    </template>
  </UModal>
</template>
