// HTML escaping for every server-rendered page: the disclaimer page and its opt-out form (docs/security.md DSC-2), the
// editor listener's own pages (services/editor/pages.ts) and the API reference (utils/api-docs.ts). No other escaper
// exists, so a hardening here reaches all of them (test/utils/html.test.ts checks).

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char]!)
}
