<script setup lang="ts">
import type { UpdateDisclaimerBody } from '#shared/schemas/disclaimer'
import type { Disclaimer } from '#shared/types/disclaimer'
import {
  DISCLAIMER_CONTENT_MAX_BYTES,
  DISCLAIMER_EXAMPLE_MARKDOWN,
  DISCLAIMER_TITLE_MAX_LENGTH,
  type DisclaimerPlaceholder,
  utf8Length,
} from '#shared/utils/disclaimer'
import type { DisclaimerFormat } from '#shared/utils/enums'

// The disclaimer page (docs/ui.md §5.26): the state of the public page (its URL, whether it is published and whether
// its opt-out form takes requests), the editor of its format, title and content with the placeholders, and a preview
// rendered by the server. Never polled: the page loads on mount and on "Refresh". The form is filled from one loaded
// revision and saves only the changed fields with that revision, so a save over another admin's change is a 409, shown
// as "Changed by another admin" with "Reload"; a refresh keeps unsaved edits.
definePageMeta({ admin: true })
useHead({ title: 'Disclaimer page · scantor' })

const route = useRoute()
const router = useRouter()
const toast = useToast()
const page = useDisclaimer()

type Tab = 'edit' | 'preview'
const TABS: { label: string; value: Tab; icon: string }[] = [
  { label: 'Edit', value: 'edit', icon: 'i-lucide-pencil' },
  { label: 'Preview', value: 'preview', icon: 'i-lucide-eye' },
]
const tab = computed<Tab>({
  get: () => (route.query.tab === 'preview' ? 'preview' : 'edit'),
  set: (value) => void router.replace({ query: { ...route.query, tab: value === 'edit' ? undefined : value } }),
})

const FORMAT_ITEMS: { label: string; value: DisclaimerFormat }[] = [
  { label: 'Markdown', value: 'markdown' },
  { label: 'HTML', value: 'html' },
]

const PLACEHOLDERS: { name: DisclaimerPlaceholder; text: string }[] = [
  { name: 'optOutForm', text: 'the opt-out form; requests are accepted only while the page contains it' },
  { name: 'disclaimerUrl', text: 'the URL of the page' },
  { name: 'visitorIp', text: 'the IP address of the visitor' },
]
const placeholder = (name: DisclaimerPlaceholder) => `{{${name}}}`

// ── the form ─────────────────────────────────────────────────────────────────

interface DisclaimerForm {
  enabled: boolean
  format: DisclaimerFormat
  title: string
  content: string
}

const form = reactive<DisclaimerForm>({ enabled: false, format: 'markdown', title: '', content: '' })
/** The loaded page the form was filled from: the base of `changes` and of the revision a save sends. */
const base = shallowRef<Disclaimer | null>(null)
const conflict = ref(false)
const saving = ref(false)
const saveError = ref<string | null>(null)

function fill(disclaimer: Disclaimer): void {
  base.value = disclaimer
  Object.assign(form, { enabled: disclaimer.enabled, format: disclaimer.format, title: disclaimer.title, content: disclaimer.content })
  conflict.value = false
  saveError.value = null
}

const changes = computed<Omit<UpdateDisclaimerBody, 'revision'>>(() => {
  const loaded = base.value
  if (!loaded) return {}
  const body: Omit<UpdateDisclaimerBody, 'revision'> = {}
  if (form.enabled !== loaded.enabled) body.enabled = form.enabled
  if (form.format !== loaded.format) body.format = form.format
  if (form.title.trim() !== loaded.title) body.title = form.title.trim()
  if (form.content !== loaded.content) body.content = form.content
  return body
})
const dirty = computed(() => Object.keys(changes.value).length > 0)
const contentBytes = computed(() => utf8Length(form.content))
const contentTooLarge = computed(() => contentBytes.value > DISCLAIMER_CONTENT_MAX_BYTES)
const canSave = computed(() => dirty.value && !contentTooLarge.value && !conflict.value && !saving.value)

// A load fills the form unless it holds unsaved edits; edits over an older revision than the loaded one are a conflict.
watch(page.disclaimer, (loaded) => {
  if (!loaded || saving.value) return
  if (!base.value || !dirty.value) fill(loaded)
  else if (loaded.revision === base.value.revision) base.value = loaded
  else conflict.value = true
})

onMounted(() => {
  page.load().catch((cause: unknown) => console.error('[disclaimer] loading the disclaimer page failed', cause))
})

function refresh(): void {
  page.load().catch((cause: unknown) => console.error('[disclaimer] loading the disclaimer page failed', cause))
}

/** "Reload" of the conflict alert: drops the unsaved edits and fills the form from the newest page. */
async function reload(): Promise<void> {
  try {
    fill(await page.load())
  } catch (cause) {
    console.error('[disclaimer] reloading the disclaimer page failed', cause)
  }
}

async function save(): Promise<void> {
  const loaded = base.value
  if (!loaded || !canSave.value) return
  saving.value = true
  saveError.value = null
  try {
    const saved = await page.save({ ...changes.value, revision: loaded.revision })
    fill(saved)
    toast.add({ title: 'Disclaimer page saved', color: 'success', icon: 'i-lucide-check' })
  } catch (cause) {
    const apiError = toApiError(cause)
    if (apiError.code === 'invalidState') conflict.value = true
    else {
      const issues = errorIssues(apiError)
      saveError.value =
        issues.length > 0 ? issues.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message)).join('; ') : errorMessage(apiError)
    }
  } finally {
    saving.value = false
  }
}

function insertExample(): void {
  if (form.content.trim() !== '') return
  form.content = DISCLAIMER_EXAMPLE_MARKDOWN
  // The example is Markdown.
  form.format = 'markdown'
}

// ── the state of the saved page ──────────────────────────────────────────────

const saved = computed(() => page.disclaimer.value)
const pageUrl = computed(() => safeHttpUrl(saved.value?.url))
const unpublishedReasons = computed(() => (saved.value ? disclaimerUnpublishedReasons(saved.value) : []))
const formStatus = computed(() => (saved.value ? optOutFormStatus(saved.value) : null))
</script>

<template>
  <UDashboardPanel id="admin-disclaimer">
    <template #header>
      <UDashboardNavbar title="Disclaimer page">
        <template #leading>
          <SidebarCollapseButton />
        </template>
        <template #right>
          <RefreshButton :loading="page.loading.value" @click="refresh" />
          <UButton
            v-if="pageUrl"
            label="Open disclaimer page"
            trailing-icon="i-lucide-external-link"
            color="neutral"
            variant="outline"
            size="sm"
            :to="pageUrl"
            external
            target="_blank"
            rel="noopener noreferrer"
          />
          <UButton label="Save disclaimer page" icon="i-lucide-save" size="sm" :loading="saving" :disabled="!canSave" @click="save" />
        </template>
      </UDashboardNavbar>
      <UDashboardToolbar>
        <UTabs v-model="tab" :items="TABS" :content="false" size="sm" variant="link" aria-label="Disclaimer page tabs" />
      </UDashboardToolbar>
    </template>

    <template #body>
      <UAlert
        v-if="page.error.value"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        title="The disclaimer page could not be loaded"
        :description="errorMessage(page.error.value)"
      />
      <UAlert
        v-if="conflict"
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        title="Changed by another admin"
        description="The disclaimer page was saved by another admin after you loaded it. Reload to see their version; your unsaved changes are discarded."
        :actions="[{ label: 'Reload', icon: 'i-lucide-rotate-cw', color: 'warning', variant: 'outline', onClick: () => void reload() }]"
      />
      <UAlert
        v-if="saveError"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        title="The disclaimer page could not be saved"
        :description="saveError"
      />

      <USkeleton v-if="!saved && !page.error.value" class="h-40 w-full" />

      <template v-if="saved && base">
        <UCard :ui="{ body: 'p-4 sm:p-4' }" data-testid="disclaimer-state">
          <p class="section-label mb-2">State</p>
          <UAlert
            v-if="saved.url === null"
            color="info"
            variant="subtle"
            icon="i-lucide-info"
            title="SCANTOR_DISCLAIMER_URL is not set: the page is not served"
            description="Approved opt-outs are enforced all the same, and the opt-out list can be edited."
            class="mb-3"
          />
          <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm">
            <template v-if="saved.url">
              <dt class="text-xs text-muted">URL</dt>
              <dd class="font-mono text-xs break-all">{{ saved.url }}</dd>
            </template>
            <dt class="text-xs text-muted">Page</dt>
            <dd class="flex flex-wrap items-center gap-2">
              <UBadge
                :label="saved.published ? 'published' : 'not published'"
                :color="saved.published ? 'success' : 'neutral'"
                :icon="saved.published ? 'i-lucide-globe' : 'i-lucide-circle-off'"
                variant="subtle"
                size="xs"
              />
              <span v-if="unpublishedReasons.length > 0" class="text-xs text-muted">{{ unpublishedReasons.join(', ') }}</span>
            </dd>
            <dt class="text-xs text-muted">Opt-out form</dt>
            <dd class="flex items-center gap-1.5 text-sm" :class="formStatus?.active ? 'text-success' : 'text-muted'">
              <UIcon :name="formStatus?.active ? 'i-lucide-circle-check' : 'i-lucide-circle-off'" class="size-4 shrink-0" aria-hidden="true" />
              <span>{{ formStatus?.text }}</span>
            </dd>
            <dt class="text-xs text-muted">Updated</dt>
            <dd class="flex flex-wrap items-center gap-1 text-sm">
              <template v-if="saved.updatedAt">
                <RelativeTime :value="saved.updatedAt" />
                <span v-if="saved.updatedBy" class="inline-flex items-center gap-1">
                  by <IdChip :id="saved.updatedBy" :copy-label="`Copy id of admin ${saved.updatedBy}`" />
                </span>
                <span class="text-xs text-dimmed">· revision {{ saved.revision }}</span>
              </template>
              <span v-else class="text-muted">never saved</span>
            </dd>
          </dl>
        </UCard>

        <UCard v-if="tab === 'edit'" class="mt-4" :ui="{ body: 'p-4 sm:p-4' }">
          <form class="space-y-4" @submit.prevent="save">
            <div class="flex flex-wrap items-end gap-4">
              <UFormField help="The page is served only while it is enabled, has content and SCANTOR_DISCLAIMER_URL is set.">
                <USwitch v-model="form.enabled" label="Enabled" aria-label="Enable the disclaimer page" />
              </UFormField>
            </div>
            <div class="grid gap-4 sm:grid-cols-[12rem_1fr]">
              <UFormField label="Format" help="Markdown renders in the built-in layout; HTML is served as the complete document.">
                <USelect v-model="form.format" :items="FORMAT_ITEMS" aria-label="Format" class="w-full" />
              </UFormField>
              <UFormField label="Title" hint="used by the Markdown layout">
                <UInput v-model="form.title" :maxlength="DISCLAIMER_TITLE_MAX_LENGTH" autocomplete="off" class="w-full" aria-label="Title" />
              </UFormField>
            </div>
            <UFormField label="Content">
              <UTextarea
                v-model="form.content"
                :rows="16"
                :maxrows="48"
                autoresize
                spellcheck="false"
                class="w-full font-mono text-xs"
                aria-label="Content"
                :color="contentTooLarge ? 'error' : undefined"
                :highlight="contentTooLarge"
                :aria-invalid="contentTooLarge"
              />
              <template #help>
                <span :class="contentTooLarge ? 'text-error' : ''">
                  {{ formatBytes(contentBytes) }} of 128 KiB{{ contentTooLarge ? ': the content is too large to save' : '' }}
                </span>
              </template>
            </UFormField>
            <div class="space-y-2 rounded-md border border-default p-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <p class="section-label">Placeholders</p>
                <UButton
                  label="Insert example"
                  icon="i-lucide-sparkles"
                  color="neutral"
                  variant="outline"
                  size="xs"
                  :disabled="form.content.trim() !== ''"
                  @click="insertExample"
                />
              </div>
              <ul class="space-y-1 text-sm" aria-label="Placeholders">
                <li v-for="entry in PLACEHOLDERS" :key="entry.name" class="flex items-center gap-2">
                  <code class="font-mono text-xs">{{ placeholder(entry.name) }}</code>
                  <CopyButton :value="placeholder(entry.name)" :label="`Copy ${placeholder(entry.name)}`" />
                  <span class="text-xs text-muted">{{ entry.text }}</span>
                </li>
              </ul>
              <p class="text-xs text-dimmed">
                Raw HTML is not sanitized, but the page runs no scripts. Visitors who write into the opt-out form create opt-out requests for review under
                <NuxtLink to="/admin/opt-outs" class="text-primary hover:underline">Opt-outs</NuxtLink>.
              </p>
            </div>
          </form>
        </UCard>

        <DisclaimerPreview v-else class="mt-4" :format="form.format" :title="form.title" :content="form.content" :render="page.preview" />
      </template>
    </template>
  </UDashboardPanel>
</template>
