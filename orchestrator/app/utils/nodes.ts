import type { DropdownMenuItem } from '@nuxt/ui'
import type { ScantorNode } from '#shared/types/nodes'
import type { PendingReason } from '#shared/utils/enums'
import { stripEscapes } from './ansi'
import { formatDuration } from './format'
import { resolverWarning } from './node-resolver'
import { nodeOptOutWarning } from './opt-outs'

// Nodes in the UI (docs/ui.md §5.15): a node's worker capacity and its warnings, shared by the nodes table, the node
// canvas and the overview, the menu "Node actions for <name>" of the table's rows and the canvas's cards, and the
// labels of the reasons why workers wait for placement (scan conditions and the master card of the node canvas). Pure
// functions.

/** A clock offset above this is a warning. */
export const NODE_CLOCK_SKEW_MS = 2000

/** The node's worker capacity: the smaller of the daemon's reported max workers and the admin worker limit. */
export function nodeCapacity(node: Pick<ScantorNode, 'info' | 'maxWorkers'>): number | null {
  const reported = node.info?.maxWorkers ?? null
  if (reported === null) return node.maxWorkers
  return node.maxWorkers === null ? reported : Math.min(reported, node.maxWorkers)
}

/**
 * The warnings of a node: egress deny list or network isolation missing, a clock offset, a node resolver that cannot
 * serve, an opt-out list that is not applied or stale. A missing opt-out report needs the blocklist to judge (nothing
 * may be required), so the node page and the opt-outs' enforcement tab show it, not these warnings.
 */
export function nodeWarnings(node: Pick<ScantorNode, 'info'>): string[] {
  const result: string[] = []
  if (node.info?.egressDenyApplied === false) result.push('Egress deny list not applied')
  if (node.info?.networkIsolated === false) result.push('Network not isolated')
  const offset = node.info?.clockOffsetMs
  if (offset !== undefined && Math.abs(offset) > NODE_CLOCK_SKEW_MS) result.push(`Clock off by ${formatDuration(Math.abs(offset))}`)
  const resolver = resolverWarning(node.info?.resolver)
  if (resolver) result.push(resolver)
  const optOut = nodeOptOutWarning(node.info?.optOut)
  if (optOut) result.push(optOut)
  return result
}

/** Why the token actions of the built-in node are disabled (a label above them in its menu). */
export const BUILTIN_NODE_TOKEN_HINT = "The built-in node's token is derived from SCANTOR_SECRET"

/** The actions of a node's menu; the page handles them (forms, confirmations, token reveal). */
export type NodeAction = 'edit' | 'join' | 'rotate' | 'revoke' | 'delete'

/**
 * The items of "Node actions for <name>": Edit (left out with `edit: false`, where a button of its own edits the node)
 * and "Show join command", then "Rotate token", "Revoke token" and Delete. The three are disabled for the built-in
 * node, whose menu says why in a label above them (the menu button's tooltip is its name); "Revoke token" also for a
 * revoked node.
 */
export function nodeActionItems(
  node: Pick<ScantorNode, 'builtIn' | 'state'>,
  select: (action: NodeAction) => void,
  options: { edit?: boolean } = {},
): DropdownMenuItem[][] {
  const builtIn = node.builtIn
  const edit: DropdownMenuItem[] = options.edit === false ? [] : [{ label: 'Edit', icon: 'i-lucide-pencil', onSelect: () => select('edit') }]
  const hint: DropdownMenuItem[] = builtIn
    ? [{ type: 'label', label: BUILTIN_NODE_TOKEN_HINT, class: 'max-w-64 whitespace-normal font-normal text-muted' }]
    : []
  return [
    [...edit, { label: 'Show join command', icon: 'i-lucide-terminal', onSelect: () => select('join') }],
    [
      ...hint,
      { label: 'Rotate token', icon: 'i-lucide-key-round', disabled: builtIn, onSelect: () => select('rotate') },
      {
        label: 'Revoke token',
        icon: 'i-lucide-shield-off',
        color: 'warning',
        disabled: builtIn || node.state === 'revoked',
        onSelect: () => select('revoke'),
      },
      { label: 'Delete', icon: 'i-lucide-trash-2', color: 'error', disabled: builtIn, onSelect: () => select('delete') },
    ],
  ]
}

/** Why workers wait for placement (`workersPending`, docs/nodes.md §12.3). */
export const PENDING_REASON_LABELS: Readonly<Record<PendingReason, string>> = {
  noNodes: 'No online node matches',
  archMismatch: "No node with the revision's platform",
  selectorMismatch: 'No node matches the node selector',
  insufficientCapacity: 'Not enough free capacity',
  userMaxWorkers: 'The worker limit of the personal space is reached',
  groupMaxWorkers: 'The worker limit of the group is reached',
  dindUnavailable: 'No node allows Docker-in-Docker',
  diskLow: 'Nodes are low on disk space',
  pullLimit: 'Waiting for other image pulls',
  optOutNotApplied: 'Nodes do not enforce the opt-out list yet',
  nodeAllocation: 'The nodes the runners are allocated to cannot take them now',
  scanNodeLimit: "Every matching node holds the scan's node limit",
}

/** The label of a pending reason; an unknown reason (a newer server) as its plain text. */
export function pendingReasonLabel(reason: string): string {
  return Object.hasOwn(PENDING_REASON_LABELS, reason) ? PENDING_REASON_LABELS[reason as PendingReason] : stripEscapes(reason)
}
