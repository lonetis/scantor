import { z } from 'zod'
import {
  OPT_OUT_EMAIL_MAX_LENGTH,
  OPT_OUT_MESSAGE_MAX_LENGTH,
  OPT_OUT_NAME_MAX_LENGTH,
  OPT_OUT_REQUEST_MAX_TARGETS,
  OPT_OUT_TARGETS_TEXT_MAX_LENGTH,
} from '#shared/schemas/opt-outs'
import { OPT_OUT_REQUEST_MAX_ASNS, type OptOutTarget, parseOptOutTargetLines } from '#shared/utils/opt-out-targets'
import { escapeHtml } from '../../utils/html'

/*
 * The opt-out form of the disclaimer page (docs/api.md §9, security.md DSC-8, DSC-9): the fixed, script-free markup
 * the `{{optOutForm}}` placeholder renders (stable `scantor-opt-out…` classes and the `#opt-out` anchor, so HTML
 * content can style it), the block that replaces it after a submission, and the parsing and validation of a submitted
 * form. Every value written back into the page is HTML-escaped; no field is ever logged.
 */

export interface OptOutFormValues {
  targets: string
  name: string
  email: string
  message: string
}

export interface ParsedOptOutForm {
  /** the submitted values as sent, re-rendered into the form when it has errors */
  values: OptOutFormValues
  /** the honeypot field `website` is filled */
  honeypot: boolean
  targets: OptOutTarget[]
  /** trimmed; empty → null */
  name: string | null
  email: string | null
  message: string | null
  /** the error messages in field order (empty when the form is valid) */
  errors: string[]
}

const EMAIL = z.email().max(OPT_OUT_EMAIL_MAX_LENGTH)

function storageHint(retentionDays: number): string {
  return retentionDays > 0 ? `decided requests are deleted after ${retentionDays} days` : 'decided requests are kept until an administrator deletes them'
}

function errorsBlock(errors: readonly string[]): string {
  if (errors.length === 0) return ''
  const items = errors.map((error) => `<li>${escapeHtml(error)}</li>`).join('')
  return `<div class="scantor-opt-out-errors" role="alert"><p>Your request was not submitted:</p><ul>${items}</ul></div>\n`
}

/** The form, with the submitted values and errors when a submission is shown again. */
export function formBlock(values: Partial<OptOutFormValues> | undefined, errors: readonly string[] | undefined, retentionDays: number): string {
  const value = (field: keyof OptOutFormValues) => escapeHtml(values?.[field] ?? '')
  return `<form class="scantor-opt-out" id="opt-out" method="post" action="/opt-out#opt-out" accept-charset="utf-8">
${errorsBlock(errors ?? [])}<div class="scantor-opt-out-field">
<label for="scantor-opt-out-targets">Addresses, networks, domains or AS numbers (one per line, at most ${OPT_OUT_REQUEST_MAX_TARGETS})</label>
<textarea id="scantor-opt-out-targets" name="targets" rows="6" required maxlength="${OPT_OUT_TARGETS_TEXT_MAX_LENGTH}" spellcheck="false" autocomplete="off">${value('targets')}</textarea>
<p class="scantor-opt-out-hint">For example 192.0.2.10, 198.51.100.0/24, 2001:db8::/48, example.org or AS64500. A domain covers its subdomains.</p>
</div>
<div class="scantor-opt-out-field">
<label for="scantor-opt-out-name">Name (optional)</label>
<input id="scantor-opt-out-name" name="name" type="text" maxlength="${OPT_OUT_NAME_MAX_LENGTH}" autocomplete="name" value="${value('name')}">
</div>
<div class="scantor-opt-out-field">
<label for="scantor-opt-out-email">Email for questions (optional)</label>
<input id="scantor-opt-out-email" name="email" type="email" maxlength="${OPT_OUT_EMAIL_MAX_LENGTH}" autocomplete="email" value="${value('email')}">
</div>
<div class="scantor-opt-out-field">
<label for="scantor-opt-out-message">Message (optional)</label>
<textarea id="scantor-opt-out-message" name="message" rows="4" maxlength="${OPT_OUT_MESSAGE_MAX_LENGTH}">${value('message')}</textarea>
</div>
<div class="scantor-opt-out-trap" aria-hidden="true" style="position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden">
<label for="scantor-opt-out-website">Leave this field empty</label>
<input id="scantor-opt-out-website" name="website" type="text" tabindex="-1" autocomplete="off" value="">
</div>
<p class="scantor-opt-out-hint">To review the request we store your IP address, browser user agent and what you enter; ${storageHint(retentionDays)}.</p>
<button class="scantor-opt-out-submit" type="submit">Request opt-out</button>
</form>`
}

/** The block that replaces the form after an accepted submission. */
export function successBlock(reference: string): string {
  return `<div class="scantor-opt-out scantor-opt-out-success" id="opt-out" role="status">
<p>Thank you. Your opt-out request was received. Reference: <code>${escapeHtml(reference)}</code></p>
<p>An administrator reviews it. Until it is approved, scanning may continue.</p>
</div>`
}

function targetErrors(text: string): { targets: OptOutTarget[]; errors: string[] } {
  if (text.length > OPT_OUT_TARGETS_TEXT_MAX_LENGTH) return { targets: [], errors: ['The list of targets is too long.'] }
  const { targets: lines, issues } = parseOptOutTargetLines(text, OPT_OUT_REQUEST_MAX_TARGETS)
  const errors: string[] = []
  if (lines.length === 0 && issues.length === 0) errors.push('Enter at least one address, network, domain or AS number.')
  for (const issue of issues) {
    errors.push(issue.line === 0 ? `Enter at most ${OPT_OUT_REQUEST_MAX_TARGETS} targets.` : `Line ${issue.line} (${issue.input}): ${issue.message}.`)
  }
  const targets = lines.map((line) => line.target)
  if (targets.filter((target) => target.kind === 'asn').length > OPT_OUT_REQUEST_MAX_ASNS) errors.push(`Enter at most ${OPT_OUT_REQUEST_MAX_ASNS} AS numbers.`)
  return { targets, errors }
}

function trimmedOrNull(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/** Parses an `application/x-www-form-urlencoded` body: the first value per key counts, unknown keys are ignored. */
export function parseOptOutForm(body: Buffer): ParsedOptOutForm {
  const params = new URLSearchParams(body.toString('utf8'))
  const values: OptOutFormValues = {
    targets: params.get('targets') ?? '',
    name: params.get('name') ?? '',
    email: params.get('email') ?? '',
    message: params.get('message') ?? '',
  }
  const { targets, errors } = targetErrors(values.targets)
  const name = trimmedOrNull(values.name)
  const email = trimmedOrNull(values.email)
  const message = trimmedOrNull(values.message)
  if (name !== null && name.length > OPT_OUT_NAME_MAX_LENGTH) errors.push(`The name is too long (at most ${OPT_OUT_NAME_MAX_LENGTH} characters).`)
  if (email !== null && !EMAIL.safeParse(email).success) errors.push('Enter a valid email address or leave the field empty.')
  if (message !== null && message.length > OPT_OUT_MESSAGE_MAX_LENGTH)
    errors.push(`The message is too long (at most ${OPT_OUT_MESSAGE_MAX_LENGTH} characters).`)
  return { values, honeypot: (params.get('website') ?? '').trim() !== '', targets, name, email, message, errors }
}
