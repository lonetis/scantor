import { describe, expect, it } from 'vitest'
import { formBlock, parseOptOutForm, successBlock } from '../../../server/services/disclaimer/form'

// The opt-out form of the disclaimer page (docs/api.md §9, security.md DSC-8, DSC-9): fixed markup, the first value per
// key, the honeypot, and the exact error messages in field order.

function body(fields: Record<string, string> | [string, string][]): Buffer {
  return Buffer.from(new URLSearchParams(fields).toString(), 'utf8')
}

describe('parseOptOutForm', () => {
  it('parses valid targets in line order, canonical and deduplicated, with trimmed contact fields', () => {
    const form = parseOptOutForm(
      body({
        targets: '192.0.2.10\r\n\r\n 198.51.100.7/24 \nEXAMPLE.org\n2001:DB8::1\nas064500\nexample.org',
        name: '  Jane Doe ',
        email: ' noc@example.org ',
        message: '',
        website: '',
        unknown: 'ignored',
      }),
    )
    expect(form.errors).toEqual([])
    expect(form.honeypot).toBe(false)
    expect(form.targets).toEqual([
      { kind: 'ip', value: '192.0.2.10' },
      { kind: 'cidr', value: '198.51.100.0/24' },
      { kind: 'domain', value: 'example.org' },
      { kind: 'ip', value: '2001:db8::1' },
      { kind: 'asn', value: 'AS64500' },
    ])
    expect(form).toMatchObject({ name: 'Jane Doe', email: 'noc@example.org', message: null })
    expect(form.values).toEqual({
      targets: '192.0.2.10\r\n\r\n 198.51.100.7/24 \nEXAMPLE.org\n2001:DB8::1\nas064500\nexample.org',
      name: '  Jane Doe ',
      email: ' noc@example.org ',
      message: '',
    })
  })

  it('takes the first value of a repeated key and treats missing fields as empty', () => {
    const form = parseOptOutForm(
      body([
        ['targets', '192.0.2.1'],
        ['targets', 'not valid at all'],
        ['website', ''],
        ['website', 'filled'],
      ]),
    )
    expect(form.errors).toEqual([])
    expect(form.targets).toEqual([{ kind: 'ip', value: '192.0.2.1' }])
    expect(form.honeypot).toBe(false)
    expect(form).toMatchObject({ name: null, email: null, message: null, values: { name: '', email: '', message: '' } })
  })

  it('reports a filled honeypot (after trimming)', () => {
    expect(parseOptOutForm(body({ targets: '192.0.2.1', website: 'https://spam.example' })).honeypot).toBe(true)
    expect(parseOptOutForm(body({ targets: '192.0.2.1', website: '   ' })).honeypot).toBe(false)
  })

  it('asks for at least one target', () => {
    for (const targets of ['', '\n \r\n  ']) {
      expect(parseOptOutForm(body({ targets })).errors).toEqual(['Enter at least one address, network, domain or AS number.'])
    }
    expect(parseOptOutForm(Buffer.alloc(0)).errors).toEqual(['Enter at least one address, network, domain or AS number.'])
  })

  it('names every invalid line with its number, its text and the parser message', () => {
    const form = parseOptOutForm(body({ targets: `192.0.2.1\n10.0.0.1\n\n${'x'.repeat(100)}\n13335\n*.example.org` }))
    expect(form.errors).toEqual([
      'Line 2 (10.0.0.1): private, local and other special-purpose addresses cannot be opted out.',
      `Line 4 (${'x'.repeat(80)}): must be a fully qualified domain (example.org).`,
      'Line 5 (13335): write AS numbers with the AS prefix (AS64500).',
      'Line 6 (*.example.org): write the domain without "*." (a domain covers its subdomains).',
    ])
    expect(form.targets).toEqual([{ kind: 'ip', value: '192.0.2.1' }])
  })

  it('refuses more than 32 targets and more than 4 AS numbers', () => {
    const many = Array.from({ length: 33 }, (_, i) => `192.0.2.${i + 1}`).join('\n')
    expect(parseOptOutForm(body({ targets: many })).errors).toEqual(['Enter at most 32 targets.'])
    const asns = ['AS64496', 'AS64497', 'AS64498', 'AS64499', 'AS64500'].join('\n')
    expect(parseOptOutForm(body({ targets: asns })).errors).toEqual(['Enter at most 4 AS numbers.'])
    expect(parseOptOutForm(body({ targets: asns.split('\n').slice(0, 4).join('\n') })).errors).toEqual([])
  })

  it('refuses a target list longer than 8192 characters without parsing it', () => {
    const targets = `${'192.0.2.1\n'.repeat(819)}192.0.2.10`
    expect(targets.length).toBeGreaterThan(8192)
    expect(parseOptOutForm(body({ targets })).errors).toEqual(['The list of targets is too long.'])
  })

  it('checks name, email and message in field order after the targets', () => {
    const form = parseOptOutForm(body({ targets: '10.0.0.1', name: 'n'.repeat(201), email: 'not an address', message: 'm'.repeat(2001) }))
    expect(form.errors).toEqual([
      'Line 1 (10.0.0.1): private, local and other special-purpose addresses cannot be opted out.',
      'The name is too long (at most 200 characters).',
      'Enter a valid email address or leave the field empty.',
      'The message is too long (at most 2000 characters).',
    ])
    expect(parseOptOutForm(body({ targets: '192.0.2.1', name: 'n'.repeat(200), message: 'm'.repeat(2000) })).errors).toEqual([])
    const long = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}.org`
    expect(long.length).toBeGreaterThan(254)
    expect(parseOptOutForm(body({ targets: '192.0.2.1', email: long })).errors).toEqual(['Enter a valid email address or leave the field empty.'])
  })

  it('decodes UTF-8 form encoding', () => {
    const form = parseOptOutForm(body({ targets: 'Bücher.example', message: '研究' }))
    expect(form.targets).toEqual([{ kind: 'domain', value: 'xn--bcher-kva.example' }])
    expect(form.message).toBe('研究')
  })
})

describe('formBlock and successBlock', () => {
  it('renders the fixed form markup without errors', () => {
    const html = formBlock(undefined, undefined, 90)
    expect(
      html.startsWith(
        '<form class="scantor-opt-out" id="opt-out" method="post" action="/opt-out#opt-out" accept-charset="utf-8">\n<div class="scantor-opt-out-field">',
      ),
    ).toBe(true)
    expect(html).toContain('<label for="scantor-opt-out-targets">Addresses, networks, domains or AS numbers (one per line, at most 32)</label>')
    expect(html).toContain(
      '<textarea id="scantor-opt-out-targets" name="targets" rows="6" required maxlength="8192" spellcheck="false" autocomplete="off"></textarea>',
    )
    expect(html).toContain('<input id="scantor-opt-out-name" name="name" type="text" maxlength="200" autocomplete="name" value="">')
    expect(html).toContain('<input id="scantor-opt-out-email" name="email" type="email" maxlength="254" autocomplete="email" value="">')
    expect(html).toContain('<textarea id="scantor-opt-out-message" name="message" rows="4" maxlength="2000"></textarea>')
    expect(html).toContain('<input id="scantor-opt-out-website" name="website" type="text" tabindex="-1" autocomplete="off" value="">')
    expect(html).not.toContain('scantor-opt-out-errors')
    expect(html.endsWith('<button class="scantor-opt-out-submit" type="submit">Request opt-out</button>\n</form>')).toBe(true)
  })

  it('renders the errors block and the escaped values', () => {
    const html = formBlock({ targets: 'a&b', name: '<n>', email: '"e"', message: "it's" }, ['First <one>.', 'Second.'], 0)
    expect(html).toContain(
      'accept-charset="utf-8">\n<div class="scantor-opt-out-errors" role="alert"><p>Your request was not submitted:</p><ul><li>First &lt;one&gt;.</li><li>Second.</li></ul></div>\n<div class="scantor-opt-out-field">',
    )
    expect(html).toContain('autocomplete="off">a&amp;b</textarea>')
    expect(html).toContain('value="&lt;n&gt;"')
    expect(html).toContain('value="&quot;e&quot;"')
    expect(html).toContain('maxlength="2000">it&#39;s</textarea>')
    expect(html).toContain('decided requests are kept until an administrator deletes them.')
  })

  it('renders the success block with the reference', () => {
    expect(successBlock('6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b')).toBe(
      '<div class="scantor-opt-out scantor-opt-out-success" id="opt-out" role="status">\n<p>Thank you. Your opt-out request was received. Reference: <code>6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b</code></p>\n<p>An administrator reviews it. Until it is approved, scanning may continue.</p>\n</div>',
    )
  })
})
