<script setup lang="ts">
import { OPT_OUT_NOTE_MAX_LENGTH } from '#shared/schemas/opt-outs'
import type { OptOutRequest } from '#shared/types/opt-outs'
import type { RejectOptOutRequestInput } from '~/composables/useOptOuts'

// Reject an opt-out request (docs/ui.md §5.27) with an optional note; nothing is blocked. The request and the
// submitter's data are kept until the retention period ends (or an admin deletes them).
const props = defineProps<{
  request: OptOutRequest | null
  reject: (optOutRequestId: string, body: RejectOptOutRequestInput) => Promise<OptOutRequest>
}>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ rejected: [request: OptOutRequest] }>()

const note = ref('')
const saving = ref(false)
const error = ref<string | null>(null)

watch(
  [open, () => props.request?.id],
  ([isOpen]) => {
    if (!isOpen) return
    note.value = ''
    error.value = null
  },
  { immediate: true },
)

const description = computed(() => {
  const targets = props.request?.targets ?? []
  const first = targets[0] ? stripEscapes(targets[0].value) : ''
  return targets.length > 1 ? `${first} and ${plural(targets.length - 1, 'other target')} stay scannable.` : `${first} stays scannable.`
})

async function submit(): Promise<void> {
  const request = props.request
  if (!request) return
  saving.value = true
  error.value = null
  try {
    const trimmed = note.value.trim()
    const rejected = await props.reject(request.id, trimmed ? { note: trimmed } : {})
    open.value = false
    emit('rejected', rejected)
  } catch (cause) {
    const apiError = toApiError(cause)
    error.value = apiError.code === 'invalidState' ? 'The request was decided meanwhile; reload the list to see its state.' : errorMessage(apiError)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" title="Reject opt-out request" :description="description" :ui="{ content: 'sm:max-w-lg' }" :content="dialogContent">
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <form id="opt-out-reject-form" class="space-y-3" @submit.prevent="submit">
        <UFormField label="Note" :hint="`optional, ≤ ${OPT_OUT_NOTE_MAX_LENGTH} characters`" help="Stored with the request for other admins.">
          <UTextarea v-model="note" :maxlength="OPT_OUT_NOTE_MAX_LENGTH" :rows="3" autoresize class="w-full" aria-label="Note" />
        </UFormField>
        <UAlert
          v-if="error"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          title="The opt-out request could not be rejected"
          :description="error"
        />
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton type="submit" form="opt-out-reject-form" label="Reject opt-out request" icon="i-lucide-x" color="error" :loading="saving" />
      </div>
    </template>
  </UModal>
</template>
