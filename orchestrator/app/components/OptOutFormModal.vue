<script setup lang="ts">
import { OPT_OUT_NOTE_MAX_LENGTH, OPT_OUT_TARGETS_TEXT_MAX_LENGTH } from '#shared/schemas/opt-outs'
import type { UpdateOptOutBody } from '#shared/schemas/opt-outs'
import type { OptOut } from '#shared/types/opt-outs'
import { OPT_OUT_REQUEST_MAX_TARGETS, type OptOutCoverage, parseOptOutTargetLines } from '#shared/utils/opt-out-targets'
import type { CreateOptOutInput } from '~/composables/useOptOuts'

// Add opt-outs or edit one (docs/ui.md §5.27). Create: one target per line, parsed with the shared parser so invalid
// lines show as "Line <n>: <message>" before anything is sent; one createOptOut per target, with "Block resolved
// addresses" for domains, the note, and `confirm: true` once the warnings of a broad selection were shown. Lines the
// server refused stay in the field with their errors; the added ones leave it. Edit: address blocking of a domain and
// the note (empty clears it). Errors stay inline.
const props = withDefaults(
  defineProps<{
    mode: 'create' | 'edit'
    optOut?: OptOut | null
    create: (body: CreateOptOutInput) => Promise<OptOut>
    update: (optOutId: string, body: UpdateOptOutBody) => Promise<OptOut>
  }>(),
  { optOut: null },
)
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ created: [optOuts: OptOut[]]; saved: [optOut: OptOut] }>()

const state = reactive({ targets: '', blockAddresses: true, note: '' })
const saving = ref(false)
const error = ref<string | null>(null)
/** The server's refusals of the last attempt, one per target. */
const lineErrors = ref<string[]>([])
const serverCoverage = shallowRef<OptOutCoverage | null>(null)

watch(
  [open, () => props.mode, () => props.optOut?.id],
  ([isOpen]) => {
    if (!isOpen) return
    error.value = null
    lineErrors.value = []
    serverCoverage.value = null
    const current = props.mode === 'edit' ? props.optOut : null
    Object.assign(state, { targets: '', blockAddresses: current?.blockAddresses ?? true, note: current?.note ?? '' })
  },
  { immediate: true },
)

const parsed = computed(() => parseOptOutTargetLines(state.targets, OPT_OUT_REQUEST_MAX_TARGETS))
const lineIssues = computed(() =>
  parsed.value.issues.map((issue) =>
    issue.line === 0 ? `Enter at most ${OPT_OUT_REQUEST_MAX_TARGETS} targets at once.` : `Line ${issue.line}: ${issue.message}`,
  ),
)
const hasDomain = computed(() => parsed.value.targets.some(({ target }) => target.kind === 'domain'))
const warnings = computed(() => {
  if (props.mode !== 'create') return []
  const own = coverageWarnings(parsed.value.targets.map(({ target }) => ({ kind: target.kind, value: target.value, blockAddresses: state.blockAddresses })))
  const server = serverCoverage.value ? coverageWarningsOf(serverCoverage.value) : []
  return [...new Set([...own, ...server])]
})
const canCreate = computed(() => parsed.value.targets.length > 0 && parsed.value.issues.length === 0 && state.targets.length <= OPT_OUT_TARGETS_TEXT_MAX_LENGTH)

const editChanges = computed<UpdateOptOutBody>(() => {
  const current = props.optOut
  if (props.mode !== 'edit' || !current) return {}
  const body: UpdateOptOutBody = {}
  if (current.kind === 'domain' && state.blockAddresses !== current.blockAddresses) body.blockAddresses = state.blockAddresses
  const note = state.note.trim()
  if (note !== (current.note ?? '')) body.note = note === '' ? null : note
  return body
})
const editDirty = computed(() => Object.keys(editChanges.value).length > 0)

const title = computed(() => (props.mode === 'edit' && props.optOut ? `Edit opt-out ${stripEscapes(props.optOut.value)}` : 'Add opt-outs'))
const submitLabel = computed(() =>
  props.mode === 'edit' ? 'Save opt-out' : parsed.value.targets.length > 1 ? `Add ${parsed.value.targets.length} opt-outs` : 'Add opt-out',
)

function problemOf(cause: unknown): { message: string; confirm: OptOutCoverage | null } {
  const apiError = toApiError(cause)
  if (apiError.code === 'confirmationRequired')
    return { message: 'needs a confirmation of the broad selection', confirm: coverageFromDetails(apiError.details) }
  if (apiError.code === 'alreadyExists') return { message: 'is already in the opt-out list', confirm: null }
  const issues = errorIssues(apiError)
  return { message: issues.length > 0 ? issues.map((issue) => issue.message).join('; ') : errorMessage(apiError), confirm: null }
}

async function createAll(): Promise<void> {
  const confirm = warnings.value.length > 0
  const note = state.note.trim()
  const lines = state.targets.split(/\r?\n/)
  const failed: { line: number; message: string }[] = []
  const created: OptOut[] = []
  let confirmation: OptOutCoverage | null = null
  for (const { line, target } of parsed.value.targets) {
    try {
      created.push(
        await props.create({
          target: target.value,
          ...(target.kind === 'domain' ? { blockAddresses: state.blockAddresses } : {}),
          ...(note ? { note } : {}),
          ...(confirm ? { confirm: true } : {}),
        }),
      )
    } catch (cause) {
      const problem = problemOf(cause)
      if (problem.confirm) confirmation = problem.confirm
      failed.push({ line, message: `${target.value} ${problem.message}` })
    }
  }
  if (created.length > 0) emit('created', created)
  if (failed.length === 0) {
    open.value = false
    return
  }
  // Keep only the lines that failed, so the admin can fix them and add them again.
  state.targets = failed.map(({ line }) => lines[line - 1]!.trim()).join('\n')
  lineErrors.value = failed.map(({ message }) => message)
  if (confirmation) serverCoverage.value = confirmation
  error.value = created.length > 0 ? `${plural(created.length, 'opt-out')} added; the lines below were not.` : null
}

async function submit(): Promise<void> {
  if (saving.value) return
  error.value = null
  lineErrors.value = []
  if (props.mode === 'create') {
    if (!canCreate.value) return
    saving.value = true
    try {
      await createAll()
    } finally {
      saving.value = false
    }
    return
  }
  const current = props.optOut
  if (!current || !editDirty.value) return
  saving.value = true
  try {
    const saved = await props.update(current.id, editChanges.value)
    open.value = false
    emit('saved', saved)
  } catch (cause) {
    error.value = problemOf(cause).message
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" :title="title" :ui="{ content: 'sm:max-w-xl' }" :content="dialogContent">
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <form id="opt-out-form" class="space-y-3" @submit.prevent="submit">
        <template v-if="mode === 'create'">
          <UFormField
            label="Targets"
            hint="one target per line"
            help="IP addresses, CIDR ranges, domains (a domain covers its subdomains) or AS numbers (AS64500). Every worker of the master stops reaching them."
          >
            <UTextarea
              v-model="state.targets"
              :rows="5"
              autoresize
              :maxlength="OPT_OUT_TARGETS_TEXT_MAX_LENGTH"
              spellcheck="false"
              autocomplete="off"
              placeholder="192.0.2.10&#10;198.51.100.0/24&#10;example.org&#10;AS64500"
              class="w-full font-mono text-xs"
              aria-label="Targets"
              autofocus
            />
          </UFormField>
          <ul v-if="lineIssues.length > 0" class="space-y-0.5 text-xs text-error" role="alert" aria-label="Invalid lines">
            <li v-for="issue in lineIssues" :key="issue" class="break-words">{{ stripEscapes(issue) }}</li>
          </ul>
          <UFormField help="Off: only DNS refuses the domains; their addresses stay reachable (for domains on shared hosting or a CDN).">
            <USwitch v-model="state.blockAddresses" label="Block resolved addresses" :disabled="!hasDomain" />
          </UFormField>
        </template>
        <template v-else-if="optOut">
          <p class="text-sm">
            <span class="text-muted">{{ optOutKindLabel(optOut.kind) }}</span>
            <span class="ms-2 font-mono text-xs break-all">{{ stripEscapes(optOut.value) }}</span>
          </p>
          <UFormField
            v-if="optOut.kind === 'domain'"
            help="Off: only DNS refuses the domain; its addresses stay reachable (for domains on shared hosting or a CDN)."
          >
            <USwitch v-model="state.blockAddresses" label="Block resolved addresses" />
          </UFormField>
        </template>
        <UFormField label="Note" :hint="`optional, ≤ ${OPT_OUT_NOTE_MAX_LENGTH} characters`" :help="mode === 'edit' ? 'Empty removes the note.' : undefined">
          <UTextarea v-model="state.note" :maxlength="OPT_OUT_NOTE_MAX_LENGTH" :rows="2" autoresize class="w-full" aria-label="Note" />
        </UFormField>
        <UAlert v-if="warnings.length > 0" color="warning" variant="subtle" icon="i-lucide-triangle-alert" title="Adding confirms a broad selection">
          <template #description>
            <ul class="list-inside list-disc">
              <li v-for="warning in warnings" :key="warning">{{ warning }}</li>
            </ul>
          </template>
        </UAlert>
        <UAlert
          v-if="error || lineErrors.length > 0"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          :title="mode === 'edit' ? 'The opt-out could not be saved' : 'Not every opt-out was added'"
        >
          <template #description>
            <p v-if="error">{{ error }}</p>
            <ul v-if="lineErrors.length > 0" class="list-inside list-disc">
              <li v-for="message in lineErrors" :key="message" class="break-words">{{ stripEscapes(message) }}</li>
            </ul>
          </template>
        </UAlert>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          type="submit"
          form="opt-out-form"
          :label="submitLabel"
          :icon="mode === 'edit' ? 'i-lucide-save' : 'i-lucide-plus'"
          :loading="saving"
          :disabled="mode === 'create' ? !canCreate : !editDirty"
        />
      </div>
    </template>
  </UModal>
</template>
