/*
 * Host names for comparison (docs/security.md DSC-1). The startup checks of SCANTOR_DISCLAIMER_URL (utils/config.ts),
 * the disclaimer listener's host check (services/disclaimer/), the dashboard listener's 421 for the disclaimer host
 * name (middleware/00.request.ts) and the master hosts of the opt-out validation compare host names through this one
 * normalizer, so an absolute name (`scantor.example.org.`, which URLs and Host headers accept) and its relative form
 * are the same host everywhere.
 */

/** A host name for comparison: lowercase, IPv6 brackets and one trailing dot (an absolute name) removed. */
export function comparableHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
}
