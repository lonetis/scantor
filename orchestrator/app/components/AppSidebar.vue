<script setup lang="ts">
import type { NavigationMenuItem } from '@nuxt/ui'
import type { NavigationLink } from '~/utils/navigation'

// The dashboard sidebar (docs/ui.md §3): logo, theme, primary actions, navigation groups, API docs and the
// user menu. Items are data from utils/navigation.ts; badges come from the singleton sidebar poll. Through the tunnel
// URL a badge above the API docs says so and names the public URL for what is not available.

const { isAdmin } = useAuth()
const { features, isTunnel, publicUrl } = useInstance()
const tunnelText = computed(() => tunnelIndicatorText(publicUrl.value))
const counts = useSidebarCounts()

function badgeFor(link: NavigationLink): NavigationMenuItem['badge'] {
  if (link.badge === 'activeScans') {
    const label = counts.activeScansLabel.value
    return label ? { label, color: 'neutral', variant: 'subtle' } : undefined
  }
  if (link.badge === 'offlineNodes') {
    const offline = counts.offlineNodes.value
    return offline ? { label: String(offline), color: 'error', variant: 'subtle' } : undefined
  }
  if (link.badge === 'pendingOptOuts') {
    const label = counts.pendingOptOutsLabel.value
    return label ? { label, color: 'warning', variant: 'subtle' } : undefined
  }
  return undefined
}

function toItem(link: NavigationLink): NavigationMenuItem {
  return {
    label: link.label,
    icon: link.icon,
    to: link.to,
    exact: link.to === '/',
    badge: badgeFor(link),
    ...(link.external ? { external: true, target: '_blank' } : {}),
  }
}

const groups = computed<NavigationMenuItem[][]>(() =>
  visibleGroups({ isAdmin: isAdmin.value, editorEnabled: features.value.editor, isTunnel: isTunnel.value }).map((group) => [
    { label: group.label, type: 'label' },
    ...group.links.map(toItem),
  ]),
)

const footerItems = computed<NavigationMenuItem[]>(() => SIDEBAR_FOOTER_LINKS.map(toItem))
const actions = SIDEBAR_ACTIONS
</script>

<template>
  <UDashboardSidebar
    id="main"
    collapsible
    resizable
    :min-size="14"
    :default-size="16"
    :max-size="24"
    :ui="{ root: 'bg-elevated/40', footer: 'border-t border-default' }"
  >
    <template #header="{ collapsed }">
      <NuxtLink to="/" class="flex min-w-0 items-center" :aria-label="collapsed ? 'scantor overview' : undefined">
        <AppLogo v-if="collapsed" variant="mark" class="h-5 shrink-0" />
        <AppLogo v-else class="h-6 min-w-0 object-contain object-left" />
      </NuxtLink>
      <ThemeToggle v-if="!collapsed" class="ms-auto" />
    </template>

    <template #default="{ collapsed }">
      <div class="flex flex-col gap-1.5">
        <UTooltip v-for="action in actions" :key="action.to" :text="action.label" :disabled="!collapsed">
          <UButton
            :to="action.to"
            :icon="action.icon"
            :label="collapsed ? undefined : action.label"
            :aria-label="collapsed ? action.label : undefined"
            :color="action.color"
            :variant="action.variant"
            size="sm"
            :block="!collapsed"
            :square="collapsed"
          />
        </UTooltip>
      </div>

      <UNavigationMenu
        :collapsed="collapsed"
        :items="groups"
        orientation="vertical"
        tooltip
        aria-label="Main navigation"
        :ui="{ label: 'text-[10px] font-semibold uppercase tracking-wider text-dimmed' }"
      />

      <div class="mt-auto flex flex-col gap-1.5">
        <UTooltip v-if="isTunnel" :text="tunnelText">
          <UBadge
            icon="i-lucide-cloud"
            :label="collapsed ? undefined : 'Tunnel URL'"
            color="warning"
            variant="subtle"
            size="sm"
            role="note"
            tabindex="0"
            :aria-label="tunnelText"
            :class="collapsed ? 'self-center' : 'self-start'"
            data-testid="tunnel-badge"
          />
        </UTooltip>
        <UNavigationMenu :collapsed="collapsed" :items="footerItems" orientation="vertical" tooltip aria-label="Documentation" />
      </div>
    </template>

    <template #footer="{ collapsed }">
      <UserMenu :collapsed="collapsed" />
    </template>
  </UDashboardSidebar>
</template>
