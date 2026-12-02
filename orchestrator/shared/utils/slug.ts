// Name rules shared by server, UI and tests (docs/data-model.md §4.1, §4.8, docs/api.md §1.4): task, script, node and
// group names, and qualified names `<group>/<name>` that address a task or script of a group space.

/** Task names, node names and pools: lowercase slug of 1–64 characters. */
export const SLUG_PATTERN = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/
export const SLUG_MAX_LENGTH = 64

/** Static route segments under /api/tasks; they can never be task names. */
export const RESERVED_TASK_NAMES = ['upload', 'import-git', 'new', 'latest'] as const

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Node label keys (≤ 32 labels per node, values ≤ 63 characters). */
export const NODE_LABEL_KEY_PATTERN = /^[a-z0-9]([a-z0-9._-]{0,61}[a-z0-9])?$/
export const NODE_LABEL_VALUE_MAX_LENGTH = 63
export const NODE_LABELS_MAX = 32

export function isSlug(value: string): boolean {
  return SLUG_PATTERN.test(value)
}

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

/** A valid task name is a slug that is neither a reserved route segment nor shaped like a uuid. */
export function isValidTaskName(value: string): boolean {
  return isSlug(value) && !isUuid(value) && !(RESERVED_TASK_NAMES as readonly string[]).includes(value)
}

/** The reason a task name is invalid, or null when it is valid. */
export function taskNameProblem(value: string): string | null {
  if (!isSlug(value)) {
    return 'must be 1–64 lowercase letters, digits or hyphens, starting and ending with a letter or digit'
  }
  if (isUuid(value)) return 'must not look like a uuid'
  if ((RESERVED_TASK_NAMES as readonly string[]).includes(value)) return `"${value}" is reserved`
  return null
}

/** A valid group name follows the task-name rules: a slug, not uuid-shaped, not a reserved word. */
export function isValidGroupName(value: string): boolean {
  return isValidTaskName(value)
}

/** Separates the group from the name in a qualified name (`team-a/echo`). */
export const QUALIFIED_NAME_SEPARATOR = '/'

/** The longest qualified name `<group>/<name>` (129): the bound of every `{task}` and `{script}` reference. */
export const QUALIFIED_NAME_MAX_LENGTH = 2 * SLUG_MAX_LENGTH + QUALIFIED_NAME_SEPARATOR.length

/**
 * A task or script reference by name: `<group>/<name>` (split at the first `/`) addresses a group space, a bare
 * `<name>` the caller's personal space. Both parts must be valid names; anything else is null.
 */
export function parseQualifiedName(ref: string): { group?: string; name: string } | null {
  const separator = ref.indexOf(QUALIFIED_NAME_SEPARATOR)
  if (separator < 0) return isValidTaskName(ref) ? { name: ref } : null
  const group = ref.slice(0, separator)
  const name = ref.slice(separator + 1)
  return isValidGroupName(group) && isValidTaskName(name) ? { group, name } : null
}

/** `team-a/echo` for a group's task or script, `echo` for a personal one. */
export function formatQualifiedName(groupName: string | null, name: string): string {
  return groupName ? `${groupName}${QUALIFIED_NAME_SEPARATOR}${name}` : name
}
