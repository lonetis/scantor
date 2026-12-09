// The disclaimer page (docs/api.md, tag disclaimer): bounds and placeholders of the disclaimer content, shared by the
// request schemas, the renderer of the disclaimer listener and the UI. Bundled into the UI.

export const DISCLAIMER_TITLE_MAX_LENGTH = 200
/** 128 KiB: below the 256 KiB MCP response cap, so get_disclaimer never truncates the content. */
export const DISCLAIMER_CONTENT_MAX_BYTES = 131_072

export const DISCLAIMER_PLACEHOLDERS = ['optOutForm', 'disclaimerUrl', 'visitorIp'] as const
export type DisclaimerPlaceholder = (typeof DISCLAIMER_PLACEHOLDERS)[number]

/** `{{name}}` with optional inner whitespace; global (use with replace/matchAll, never .test). */
export const DISCLAIMER_PLACEHOLDER_PATTERN = /\{\{\s*(optOutForm|disclaimerUrl|visitorIp)\s*\}\}/g

const OPT_OUT_FORM_PLACEHOLDER = /\{\{\s*optOutForm\s*\}\}/

/** Whether the content contains the opt-out form placeholder: submissions are accepted only while it does. */
export function hasOptOutFormPlaceholder(content: string): boolean {
  return OPT_OUT_FORM_PLACEHOLDER.test(content)
}

const encoder = new TextEncoder()

/** The UTF-8 byte length of a string (TextEncoder; browser and Node). */
export function utf8Length(value: string): number {
  return encoder.encode(value).length
}

/** The example content the UI's "Insert example" button and the guide use (Markdown; ends with {{optOutForm}}). */
export const DISCLAIMER_EXAMPLE_MARKDOWN = [
  '# About these connections',
  '',
  'This host is part of a research measurement run by **[your organisation]**. We scan publicly reachable services',
  'to study [your topic]. We do not exploit vulnerabilities, try passwords or access non-public data.',
  '',
  '- Contact: <security@example.org>',
  '- Your address as we see it: `{{visitorIp}}`',
  '- This page: {{disclaimerUrl}}',
  '',
  '## Opt out',
  '',
  'Enter the addresses, networks, domains or AS numbers you are responsible for. After an administrator approved the',
  'request, none of our scanners connects to them again.',
  '',
  '{{optOutForm}}',
].join('\n')
