<script setup lang="ts">
import { OPT_OUT_NOTE_MAX_LENGTH } from '#shared/schemas/opt-outs'
import type { OptOutImportResult } from '#shared/types/opt-outs'
import { OPT_OUT_IMPORT_MAX_BYTES, OPT_OUT_IMPORT_MAX_ISSUES, type OptOutCoverage } from '#shared/utils/opt-out-targets'
import type { ImportOptOutsInput } from '~/utils/opt-outs'

// Import opt-outs (docs/ui.md §5.27): an export file of the opt-out list or a file with one target per line, chosen or
// dropped (FileDropZone, `.json` or `.txt`), or targets pasted into the field. The dialog reads the input with the
// shared parser (readOptOutImport) and shows the targets by kind and every refused entry ("Line <n>: …", "Entry <n>:
// …") before anything is sent. "Block resolved addresses" and the note apply to plain targets (lines, strings of a JSON
// array); the entries of an export file keep theirs. One importOptOuts for the whole input: a 422 for a broad selection
// shows what the new targets add and waits for "Confirm the broad selection"; the server's refusals stay inline under
// their entries, and nothing is written then.
const props = defineProps<{ importOptOuts: (body: ImportOptOutsInput) => Promise<OptOutImportResult> }>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ imported: [result: OptOutImportResult] }>()

const file = ref<File | null>(null)
/** The text of `file` once read (null while it is read or without a file). */
const fileText = ref<string | null>(null)
const reading = ref(false)
const pasted = ref('')
const state = reactive({ blockAddresses: true, note: '' })
const saving = ref(false)
const error = ref<string | null>(null)
/** The server's refusals of the last attempt, named by their entries, and how many it counted in all. */
const serverIssues = ref<string[]>([])
const issueCount = ref(0)
/** A 422 asked for a confirmation; `coverage` is what the new targets add (null when the answer did not say). */
const confirmation = shallowRef<{ coverage: OptOutCoverage | null } | null>(null)
const confirmed = ref(false)

function resetAnswer(): void {
  error.value = null
  serverIssues.value = []
  issueCount.value = 0
  confirmation.value = null
  confirmed.value = false
}

watch(open, (isOpen) => {
  if (!isOpen) return
  file.value = null
  fileText.value = null
  pasted.value = ''
  Object.assign(state, { blockAddresses: true, note: '' })
  resetAnswer()
})

// The text of the file chosen last: a read that another choice (or "Remove file") superseded changes nothing.
let reads = 0
watch(file, async (chosen) => {
  const read = ++reads
  fileText.value = null
  reading.value = chosen !== null
  if (!chosen) return
  try {
    const text = await chosen.text()
    if (read === reads) fileText.value = text
  } catch (cause) {
    console.error('[opt-outs] reading the import file failed', cause)
    if (read === reads) error.value = 'The file could not be read.'
  } finally {
    if (read === reads) reading.value = false
  }
})

const content = computed(() => (file.value ? (fileText.value ?? '') : pasted.value))
const draft = computed(() => readOptOutImport(content.value))
// A changed input or switch is a new import: the answer to the previous one no longer applies.
watch([content, () => state.blockAddresses], resetAnswer)

const shownIssues = computed(() => draft.value.issues.slice(0, OPT_OUT_IMPORT_MAX_ISSUES))
const hiddenIssues = computed(() => draft.value.issues.length - shownIssues.value.length)
const hasPlain = computed(() => draft.value.entries.some((entry) => entry.plain))
const hasPlainDomain = computed(() => draft.value.entries.some((entry) => entry.plain && entry.target.kind === 'domain'))
const warnings = computed(() => {
  if (confirmation.value) return confirmation.value.coverage ? coverageWarningsOf(confirmation.value.coverage) : []
  return coverageWarnings(optOutImportCoverage(draft.value, state.blockAddresses))
})
const canImport = computed(
  () => !reading.value && draft.value.entries.length > 0 && draft.value.issues.length === 0 && (confirmation.value === null || confirmed.value),
)

async function submit(): Promise<void> {
  if (saving.value || !canImport.value) return
  const current = draft.value
  const confirm = confirmation.value !== null && confirmed.value
  error.value = null
  serverIssues.value = []
  issueCount.value = 0
  saving.value = true
  try {
    const result = await props.importOptOuts(optOutImportBody(current, { blockAddresses: state.blockAddresses, note: state.note, confirm }))
    open.value = false
    emit('imported', result)
  } catch (cause) {
    const apiError = toApiError(cause)
    if (apiError.code === 'confirmationRequired') {
      confirmation.value = { coverage: coverageFromDetails(apiError.details) }
      confirmed.value = false
      return
    }
    const places = current.entries.map((entry) => entry.place)
    const issues = errorIssues(apiError)
    serverIssues.value = issues.map((issue) => optOutImportIssueText(issue, places))
    const count = apiError.details.issueCount
    issueCount.value = typeof count === 'number' ? count : issues.length
    error.value = issues.length > 0 ? null : errorMessage(apiError)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" title="Import opt-outs" :ui="{ content: 'sm:max-w-2xl' }" :content="dialogContent">
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <form id="opt-out-import-form" class="space-y-3" @submit.prevent="submit">
        <p class="text-sm text-muted">
          Adds the targets of an export file of the opt-out list, from this master or another one, or of a list with one target per line. An import only adds:
          an existing opt-out at most starts blocking addresses or gets the note it lacks, and nothing is removed.
        </p>
        <FileDropZone
          v-model="file"
          :extensions="['.json', '.txt']"
          :max-bytes="OPT_OUT_IMPORT_MAX_BYTES"
          label="Drop an export file or a text file here"
          :hint="`An export file (.json) or one target per line (.txt), at most ${formatBytes(OPT_OUT_IMPORT_MAX_BYTES)}`"
          :disabled="saving"
        />
        <UFormField
          label="Or paste targets"
          hint="one per line, or the JSON of an export file"
          :help="file ? 'Remove the file to paste targets.' : 'Lines starting with # are skipped.'"
        >
          <UTextarea
            v-model="pasted"
            :rows="5"
            :maxrows="12"
            autoresize
            :disabled="file !== null || saving"
            spellcheck="false"
            autocomplete="off"
            placeholder="192.0.2.10&#10;198.51.100.0/24&#10;example.org&#10;AS64500"
            class="w-full font-mono text-xs"
            aria-label="Targets to import"
          />
        </UFormField>
        <p v-if="draft.entries.length > 0" class="text-sm" role="status" aria-label="Import preview">{{ optOutImportSummary(draft) }}</p>
        <ul v-if="draft.issues.length > 0" class="space-y-0.5 text-xs text-error" role="alert" aria-label="Invalid entries">
          <li v-for="(issue, index) in shownIssues" :key="index" class="break-words">{{ stripEscapes(issue) }}</li>
          <li v-if="hiddenIssues > 0">and {{ plural(hiddenIssues, 'more issue') }}</li>
        </ul>
        <template v-if="hasPlain">
          <UFormField help="For the plain targets. Off: only DNS refuses the domains; their addresses stay reachable (for domains on shared hosting or a CDN).">
            <USwitch v-model="state.blockAddresses" label="Block resolved addresses" :disabled="!hasPlainDomain" />
          </UFormField>
          <UFormField
            label="Note"
            :hint="`optional, ≤ ${OPT_OUT_NOTE_MAX_LENGTH} characters`"
            help="For the plain targets; the entries of an export file keep their own notes."
          >
            <UTextarea v-model="state.note" :maxlength="OPT_OUT_NOTE_MAX_LENGTH" :rows="2" autoresize class="w-full" aria-label="Note" />
          </UFormField>
        </template>
        <UAlert
          v-if="confirmation || warnings.length > 0"
          color="warning"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          :title="confirmation ? 'The new targets add a broad selection' : 'The import may need a confirmation'"
        >
          <template #description>
            <ul v-if="warnings.length > 0" class="list-inside list-disc">
              <li v-for="warning in warnings" :key="warning">{{ warning }}</li>
            </ul>
            <p v-if="!confirmation">Only the targets that are not in the opt-out list yet count; the server asks when they add this much.</p>
            <UCheckbox v-else v-model="confirmed" label="Confirm the broad selection" class="mt-2" />
          </template>
        </UAlert>
        <UAlert v-if="error || serverIssues.length > 0" color="error" variant="subtle" icon="i-lucide-circle-alert" title="Nothing was imported">
          <template #description>
            <p v-if="error">{{ error }}</p>
            <ul v-if="serverIssues.length > 0" class="list-inside list-disc" aria-label="Refused entries">
              <li v-for="(message, index) in serverIssues" :key="index" class="break-words">{{ stripEscapes(message) }}</li>
            </ul>
            <p v-if="issueCount > serverIssues.length">The first {{ formatCount(serverIssues.length) }} of {{ formatCount(issueCount) }} issues.</p>
          </template>
        </UAlert>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton type="submit" form="opt-out-import-form" label="Import opt-outs" icon="i-lucide-upload" :loading="saving" :disabled="!canImport" />
      </div>
    </template>
  </UModal>
</template>
