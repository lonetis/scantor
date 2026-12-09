import { comparableHostname } from '../../utils/hostname'

/*
 * Header rules of the disclaimer listener (docs/security.md DSC-1..DSC-3): the host-name check every answer starts with,
 * and the headers every answer carries. The page runs no script (no `script-src`, so `default-src 'none'` forbids
 * them), cannot be framed and posts only to itself. `Referrer-Policy: same-origin` (never `no-referrer`, under which
 * browsers send `Origin: null` with the page's own form). `Cache-Control: no-store`: the page can contain the visitor's
 * address, so no shared cache may keep it.
 */

export const DISCLAIMER_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"

/** The headers of an HTML answer of the disclaimer listener. */
export function disclaimerHeaders(options: { https: boolean; noStore: boolean }): Record<string, string> {
  const headers: Record<string, string> = {
    'content-security-policy': DISCLAIMER_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'content-type': 'text/html; charset=utf-8',
  }
  if (options.https) headers['strict-transport-security'] = 'max-age=31536000'
  if (options.noStore) headers['cache-control'] = 'no-store'
  return headers
}

/**
 * The host name of a `Host` header (comparableHostname of utils/hostname.ts, without port); null when absent or
 * malformed. Host names, not hosts, are compared (R2): the page is reached on Traefik's port, the tunnel's and the
 * direct port alike.
 */
export function hostnameOfHostHeader(host: string | undefined): string | null {
  if (!host) return null
  const value = host.trim()
  let hostname: string
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    if (end < 2) return null
    hostname = value.slice(1, end)
  } else {
    const colon = value.indexOf(':')
    hostname = colon === -1 ? value : value.slice(0, colon)
  }
  const comparable = comparableHostname(hostname)
  return comparable === '' ? null : comparable
}

let lastHostname: { url: string; hostname: string } | null = null

/** The host name of the disclaimer URL (comparableHostname). */
export function disclaimerHostname(disclaimerUrl: string): string {
  // The dashboard listener asks on every request, always for the same URL.
  if (lastHostname?.url !== disclaimerUrl) lastHostname = { url: disclaimerUrl, hostname: comparableHostname(new URL(disclaimerUrl).hostname) }
  return lastHostname.hostname
}

/** Whether a `Host` header names the disclaimer URL's host name (any port); false without a disclaimer URL. */
export function isDisclaimerHostHeader(host: string | undefined, disclaimerUrl: string | null): boolean {
  if (disclaimerUrl === null) return false
  const hostname = hostnameOfHostHeader(host)
  return hostname !== null && hostname === disclaimerHostname(disclaimerUrl)
}
