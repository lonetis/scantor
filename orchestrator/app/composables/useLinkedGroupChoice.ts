import type { Ref } from 'vue'
import { ref, watch } from 'vue'
import { linkedGroupChoice } from '../utils/groups'

// The group of a create form from its `?group=<id|name|personal>` link (docs/ui.md §5.6, §5.22): the GroupSelect model,
// null for the caller's personal space. A cold load renders before the caller's groups are loaded, so the link is
// resolved again once they are (a group name becomes its id, a group the caller cannot bind to becomes Personal),
// unless the user chose a space meanwhile.

export function useLinkedGroupChoice(link: unknown): Ref<string | null> {
  const { groups, loaded } = useGroups()
  const choice = ref<string | null>(linkedGroupChoice(link, groups.value, loaded.value) ?? null)
  const first = Array.isArray(link) ? link[0] : link
  if (loaded.value || typeof first !== 'string' || first === '') return choice

  let chosen = false
  const stopChoice = watch(
    choice,
    () => {
      chosen = true
    },
    { flush: 'sync' },
  )
  const stopLoaded = watch(loaded, (isLoaded) => {
    if (!isLoaded) return
    stopLoaded()
    stopChoice()
    if (!chosen) choice.value = linkedGroupChoice(link, groups.value, true) ?? null
  })
  return choice
}
