<script setup lang="ts">
import { useDebounceFn } from '@vueuse/core'
import type { PreviewDisclaimerBody } from '#shared/schemas/disclaimer'
import type { DisclaimerFormat } from '#shared/utils/enums'

// The preview tab of /admin/disclaimer (docs/ui.md §5.26, §13): the server renders the unsaved format, title and
// content as visitors would see them (previewDisclaimer), once when the tab opens and 500 ms after each edit. The
// document is shown in an iframe with an empty sandbox: an opaque origin without scripts, forms, popups or top
// navigation, so the admin's HTML can neither read the dashboard nor act in it (no v-html anywhere).
const props = defineProps<{
  format: DisclaimerFormat
  title: string
  content: string
  render: (body: PreviewDisclaimerBody) => Promise<string>
}>()

const PREVIEW_DEBOUNCE_MS = 500

const html = ref<string | null>(null)
const error = ref<string | null>(null)
const rendering = ref(false)
/** Counts renders: only the answer of the latest one is shown. */
let generation = 0

function problemText(cause: unknown): string {
  const apiError = toApiError(cause)
  const issues = errorIssues(apiError)
  return issues.length > 0 ? issues.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message)).join('; ') : errorMessage(apiError)
}

async function update(): Promise<void> {
  const current = ++generation
  rendering.value = true
  try {
    const result = await props.render({ format: props.format, title: props.title.trim(), content: props.content })
    if (current !== generation) return
    html.value = result
    error.value = null
  } catch (cause) {
    if (current === generation) error.value = problemText(cause)
  } finally {
    if (current === generation) rendering.value = false
  }
}

const schedule = useDebounceFn(() => void update(), PREVIEW_DEBOUNCE_MS)

watch(
  () => [props.format, props.title, props.content],
  () => void schedule(),
)
onMounted(() => void update())
// An answer that arrives after the tab closed is dropped.
onBeforeUnmount(() => {
  generation++
})
</script>

<template>
  <section class="space-y-2" aria-labelledby="disclaimer-preview-heading">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 id="disclaimer-preview-heading" class="section-label">Preview</h2>
      <span class="flex items-center gap-1.5 text-xs text-muted">
        <UIcon v-if="rendering" name="i-lucide-loader-circle" class="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
        {{ rendering ? 'Rendering the unsaved content…' : 'The unsaved content as visitors see it; the form does not submit here.' }}
      </span>
    </div>
    <UAlert v-if="error" color="error" variant="subtle" icon="i-lucide-circle-alert" title="The preview could not be rendered" :description="error" />
    <iframe
      v-if="html !== null"
      sandbox=""
      :srcdoc="html"
      title="Disclaimer preview"
      data-testid="disclaimer-preview"
      class="h-[70vh] w-full rounded border border-default"
    />
    <USkeleton v-else-if="!error" class="h-[70vh] w-full" />
  </section>
</template>
