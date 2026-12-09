import type { NodeOptOutState } from '#shared/utils/enums'
import type { Config } from '../../utils/config'
import { EGRESS_NETWORK } from '../../utils/docker'
import { useCollections } from '../../utils/mongo'
import { type OptOutDescriptor, optOutDescriptor } from './blocklist'

// Enforcement gates (docs/nodes.md §9.4, §12): in `strict` mode placement uses only nodes that enforce the required
// revision of the blocklist, and test runs wait for the built-in node (they run on the master's scantor-egress, outside
// placement). `bestEffort` gates nothing; the per-node verdict stays visible there (getOptOutBlocklist, metrics).

/** How long a test run waits for the built-in node to enforce the required revision before it fails. */
export const OPT_OUT_TEST_RUN_WAIT_MS = 120_000

/**
 * When this orchestrator process started. A report of the built-in node from before it is not trusted by the test-run
 * gate: after a reboot of the master the node document still says `online` with the table of the previous boot,
 * which the reboot removed, until its new daemon reports.
 */
const PROCESS_STARTED_AT = Date.now()

/** The revision placement must wait for, or null when nothing gates (bestEffort, empty blocklist, no address coverage). */
export function requiredRevisionFor(config: Pick<Config, 'optOutEnforcement'>, descriptor: OptOutDescriptor | null): number | null {
  if (config.optOutEnforcement !== 'strict' || descriptor === null) return null
  return descriptor.requiredRevision
}

/**
 * The verdict, whatever the mode: nothing is required, or the node reports state applied with a revision ≥ the
 * required one. A stale report (applied with error fetchFailed or tooLarge) still enforces its revision.
 */
export function nodeEnforcesOptOut(report: { state: NodeOptOutState; revision: number | null } | null | undefined, requiredRevision: number | null): boolean {
  return requiredRevision === null || (report != null && report.state === 'applied' && report.revision !== null && report.revision >= requiredRevision)
}

/**
 * Strict mode only: whether the built-in node enforces the required revision on the test runs' network, or why not
 * (the detail completes "the opt-out list is not enforced on the built-in node (<detail>)"). Only a current report
 * counts: the node is online and its daemon reported within SCANTOR_NODE_OFFLINE_AFTER and since this process started
 * (a stopped or crashed daemon leaves its last report behind, while its table may be gone).
 */
export async function builtInOptOutGate(
  config: Pick<Config, 'optOutEnforcement' | 'nodeOfflineAfterMs'>,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  if (config.optOutEnforcement !== 'strict') return { ok: true }
  const required = requiredRevisionFor(config, await optOutDescriptor(config))
  if (required === null) return { ok: true }
  const node = await useCollections().nodes.findOne({ builtIn: true }, { projection: { state: 1, lastSeenAt: 1, 'info.optOut': 1 } })
  const report = node?.info?.optOut
  if (!node) return { ok: false, detail: 'there is no built-in node' }
  if (node.state !== 'online') return { ok: false, detail: `it is ${node.state}` }
  const seen = node.lastSeenAt?.getTime() ?? null
  if (seen === null || seen < PROCESS_STARTED_AT || Date.now() - seen > config.nodeOfflineAfterMs) {
    return { ok: false, detail: 'its daemon has not reported recently' }
  }
  if (!report) return { ok: false, detail: 'its daemon does not report opt-out enforcement' }
  if (!nodeEnforcesOptOut(report, required)) {
    if (report.state !== 'applied') return { ok: false, detail: `its opt-out table is ${report.state}${report.error ? `: ${report.error}` : ''}` }
    return { ok: false, detail: `it enforces revision ${report.revision ?? 'none'}, revision ${required} is required` }
  }
  if (!report.networks.includes(EGRESS_NETWORK)) return { ok: false, detail: `its opt-out table does not cover ${EGRESS_NETWORK}` }
  return { ok: true }
}

/** The platform error of a test run the gate refused. */
export function optOutGateMessage(detail: string): string {
  return `the opt-out list is not enforced on the built-in node (${detail}); test runs wait for it in strict mode`
}
