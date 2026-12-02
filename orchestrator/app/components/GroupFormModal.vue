<script setup lang="ts">
import type { FormSubmitEvent } from '@nuxt/ui'
import { z } from 'zod'
import { GROUP_DESCRIPTION_MAX_LENGTH, groupName } from '#shared/schemas/groups'
import type { CreateGroupBody } from '#shared/schemas/groups'
import type { Group } from '#shared/types/groups'

// Create a group (docs/ui.md §5.25): a name (the task-name rules; it never changes, because it is part of qualified
// names and editor paths), a description, the privileged-task permission and the worker limit of the group space.
// Members are added on the group page, which opens after creation. Errors stay inline.
const props = defineProps<{ createGroup: (body: CreateGroupBody) => Promise<Group> }>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ created: [group: Group] }>()

const schema = z.object({
  name: groupName(),
  description: z.string().trim().max(GROUP_DESCRIPTION_MAX_LENGTH),
  canRunPrivileged: z.boolean(),
  maxWorkers: z.number().int().min(0).max(100_000).optional(),
})
type GroupForm = z.output<typeof schema>

const state = reactive<{ name: string; description: string; canRunPrivileged: boolean; maxWorkers: number | undefined }>({
  name: '',
  description: '',
  canRunPrivileged: false,
  maxWorkers: undefined,
})
const saving = ref(false)
const error = ref<string | null>(null)
const nameError = ref<string | null>(null)

watch(
  open,
  (value) => {
    if (!value) return
    error.value = null
    nameError.value = null
    Object.assign(state, { name: '', description: '', canRunPrivileged: false, maxWorkers: undefined })
  },
  { immediate: true },
)

async function submit(event: FormSubmitEvent<GroupForm>): Promise<void> {
  saving.value = true
  error.value = null
  nameError.value = null
  try {
    const form = event.data
    const group = await props.createGroup({
      name: form.name,
      canRunPrivileged: form.canRunPrivileged,
      ...(form.description ? { description: form.description } : {}),
      ...(form.maxWorkers !== undefined ? { maxWorkers: form.maxWorkers } : {}),
    })
    open.value = false
    emit('created', group)
  } catch (cause) {
    const apiError = toApiError(cause)
    if (apiError.code === 'alreadyExists') nameError.value = 'A group with this name already exists.'
    else error.value = apiError.message
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" title="New group" :ui="{ content: 'sm:max-w-lg' }" :content="dialogContent">
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <UForm id="group-form" :schema="schema" :state="state" class="space-y-3" @submit="submit">
        <UFormField
          label="Name"
          name="name"
          required
          hint="lowercase letters, digits, hyphens"
          help="Never changes: members address group tasks as <name>/<task>."
          :error="nameError ?? undefined"
        >
          <UInput v-model="state.name" autocomplete="off" class="w-full font-mono" placeholder="web-research" autofocus />
        </UFormField>
        <UFormField label="Description" name="description" :hint="`optional, ≤ ${GROUP_DESCRIPTION_MAX_LENGTH} characters`">
          <UTextarea v-model="state.description" :maxlength="GROUP_DESCRIPTION_MAX_LENGTH" :rows="2" autoresize class="w-full" />
        </UFormField>
        <UFormField name="canRunPrivileged" help="Scans and revisions of the group space may run Docker-in-Docker on nodes with DinD enabled.">
          <USwitch v-model="state.canRunPrivileged" label="Can run privileged tasks" />
        </UFormField>
        <UFormField
          label="Worker limit"
          name="maxWorkers"
          help="Active workers across the scans of the group space; 0 = unlimited. Empty uses the instance default."
        >
          <NumberInput
            :model-value="state.maxWorkers ?? null"
            :min="0"
            :max="100000"
            class="w-40"
            placeholder="default"
            @update:model-value="state.maxWorkers = $event ?? undefined"
          />
        </UFormField>
        <p class="text-xs text-muted">Add members on the group page after creating it.</p>
        <UAlert v-if="error" color="error" variant="subtle" icon="i-lucide-circle-alert" title="The group could not be created" :description="error" />
      </UForm>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton type="submit" form="group-form" label="Create group" :loading="saving" />
      </div>
    </template>
  </UModal>
</template>
