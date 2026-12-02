<script setup lang="ts">
import type { GroupRef } from '#shared/types/groups'

// The space of a resource (docs/ui.md §2.1): the group's name (linking to the list of that kind filtered to the group),
// or a muted "personal"; admins see whose personal space it is when it is not their own.
const props = withDefaults(
  defineProps<{
    group: GroupRef | null
    /** the list the badge links to (none: no link) */
    kind?: 'tasks' | 'scripts' | 'scans' | 'credentials' | null
    /** the owner of a personal space that is not the caller's (admins), shown after "personal" */
    ownerLabel?: string | null
    size?: 'xs' | 'sm'
  }>(),
  { kind: null, ownerLabel: null, size: 'xs' },
)

const to = computed(() => (props.kind && props.group ? groupListLink(props.kind, props.group.id) : null))
</script>

<template>
  <NuxtLink v-if="group && to" :to="to" class="inline-flex" :aria-label="`Group ${group.name}`" @click.stop>
    <UBadge
      :label="group.name"
      icon="i-lucide-group"
      color="primary"
      variant="subtle"
      :size="size"
      class="font-mono hover:underline"
      data-testid="group-badge"
    />
  </NuxtLink>
  <UBadge
    v-else-if="group"
    :label="group.name"
    icon="i-lucide-group"
    color="primary"
    variant="subtle"
    :size="size"
    class="font-mono"
    data-testid="group-badge"
  />
  <UBadge v-else :label="ownerLabel ? `personal · ${ownerLabel}` : 'personal'" color="neutral" variant="outline" :size="size" data-testid="personal-badge" />
</template>
