<script setup lang="ts">
// New scan (docs/ui.md §5.12). `?revision=<task>@<N>` preselects a revision (`<task>` may be a qualified name
// `<group>/<name>`), `?group=<id|personal>` the scan's group.
useHead({ title: 'New scan · scantor' })

const route = useRoute()
const initialRevision = computed(() => (typeof route.query.revision === 'string' ? route.query.revision : null))
const initialGroup = computed(() => (typeof route.query.group === 'string' && route.query.group !== '' ? route.query.group : null))
</script>

<template>
  <UDashboardPanel id="scans-new">
    <template #header>
      <UDashboardNavbar title="New scan">
        <template #leading>
          <SidebarCollapseButton />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="max-w-5xl">
        <NewScanForm :initial-revision="initialRevision" :initial-group="initialGroup" />
      </div>
    </template>
  </UDashboardPanel>
</template>
