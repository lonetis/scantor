<script setup lang="ts">
// Choose the git credential of a task's pull (docs/ui.md §5.7): a git task uses only credentials of its own space, so
// after the task or its credential moved, the pull asks for a credential of the task's space (or none) and stores it
// once the pull succeeds. For another user's personal task (admins) it lists that user's credentials and offers no
// "Add a credential": a new one would land in the admin's own personal space.
const props = withDefaults(defineProps<{ groupId: string | null; ownerId: string | null; taskName: string; saving?: boolean }>(), { saving: false })
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ choose: [credentialId: string | null] }>()

const NONE = 'none'
const { user } = useAuth()
const space = computed<SpaceOf>(() => ({ groupId: props.groupId, ownerId: props.ownerId }))
const foreignOwner = computed(() => foreignPersonalOwner(space.value, user.value?.id))
const { credentials, loading, load } = useCredentials(() => props.groupId, foreignOwner)
const spaceText = computed(() => (props.groupId ? 'the group' : foreignOwner.value ? 'the owner’s personal space' : 'the personal space'))
const choice = ref<string>(NONE)

const items = computed(() => [
  { label: 'None (public repository)', value: NONE },
  ...credentials.value.map((credential) => ({ label: `${credential.name} (${credential.host})`, value: credential.id })),
])

watch(open, (isOpen) => {
  if (!isOpen) return
  choice.value = NONE
  void load()
})
</script>

<template>
  <UModal
    v-model:open="open"
    title="Choose a git credential"
    :description="`The stored credential of ${taskName} is not in the task's space any more. Pull with a credential of ${spaceText}, or without one.`"
    :ui="{ content: 'sm:max-w-md' }"
    :content="dialogContent"
  >
    <template #close="{ ui }">
      <CloseButton :class="ui.close()" />
    </template>
    <template #body>
      <form id="git-credential-form" class="space-y-3" @submit.prevent="emit('choose', choice === NONE ? null : choice)">
        <UFormField label="Credential">
          <USelect v-model="choice" :items="items" :loading="loading" class="w-full" aria-label="Git credential" />
        </UFormField>
        <ULink v-if="!foreignOwner" :to="groupListLink('credentials', groupId)" target="_blank" class="text-xs text-primary hover:underline"
          >Add a credential</ULink
        >
        <p v-else class="text-xs text-muted">Only the owner can add a credential to their personal space.</p>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton type="submit" form="git-credential-form" label="Pull from git" :loading="saving" />
      </div>
    </template>
  </UModal>
</template>
