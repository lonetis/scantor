// IP addresses and ranges shared by the server, the UI and the tests: parsing, canonical formatting (RFC 5952 for
// IPv6), prefix tests on byte arrays and the client networks the opt-out submission limits key on. Used by the DNS
// servers of daemon overrides (dns-servers.ts) and the opt-out targets (opt-out-targets.ts). Bundled into the UI, so it
// parses addresses itself (no node:net).

/** 4 bytes (IPv4) or 16 bytes (IPv6). */
export type IpBytes = number[]

/** An address range: the address need not be masked unless a function says so. */
export interface IpRange {
  bytes: IpBytes
  bits: number
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const HEX_WORD = /^[0-9A-Fa-f]{1,4}$/
const PREFIX_BITS = /^(0|[1-9]\d{0,2})$/

/** The 4 bytes of a dotted IPv4 address (no leading zeros), or null. */
export function parseIpv4(text: string): IpBytes | null {
  return IPV4.test(text) ? text.split('.').map(Number) : null
}

/** The 16 bytes of an IPv6 address without zone (a dotted IPv4 tail allowed, `::` at most once), or null. */
export function parseIpv6(text: string): IpBytes | null {
  if (!text.includes(':')) return null
  const halves = text.split('::')
  if (halves.length > 2) return null
  const words: number[][] = []
  for (const [h, half] of halves.entries()) {
    const out: number[] = []
    const parts = half === '' ? [] : half.split(':')
    for (const [i, part] of parts.entries()) {
      if (h === halves.length - 1 && i === parts.length - 1 && part.includes('.')) {
        const v4 = parseIpv4(part)
        if (!v4) return null
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!)
      } else if (HEX_WORD.test(part)) {
        out.push(Number.parseInt(part, 16))
      } else {
        return null
      }
    }
    words.push(out)
  }
  const head = words[0]!
  const tail = words[1] ?? []
  const count = head.length + tail.length
  // `::` stands for at least one zero word.
  if (halves.length === 2 ? count > 7 : count !== 8) return null
  return [...head, ...Array<number>(8 - count).fill(0), ...tail].flatMap((word) => [word >> 8, word & 0xff])
}

/** An IPv4 or IPv6 address (IPv6 when it contains a colon), or null. */
export function parseIp(text: string): IpBytes | null {
  return text.includes(':') ? parseIpv6(text) : parseIpv4(text)
}

/** An IPv4-mapped IPv6 address (::ffff:a.b.c.d) as its IPv4 bytes (Go's netip Unmap); other addresses unchanged. */
export function unmapIpv4(bytes: IpBytes): IpBytes {
  if (bytes.length === 16 && bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12)
  return bytes
}

/** IPv4 dotted; IPv6 in RFC 5952 form: lowercase, the longest run of at least two zero words compressed (the first on ties). */
export function formatIp(bytes: IpBytes): string {
  if (bytes.length === 4) return bytes.join('.')
  const words = Array.from({ length: 8 }, (_, i) => (bytes[2 * i]! << 8) | bytes[2 * i + 1]!)
  let bestStart = -1
  let bestLength = 0
  for (let i = 0; i < 8;) {
    if (words[i] !== 0) {
      i++
      continue
    }
    let end = i
    while (end < 8 && words[end] === 0) end++
    if (end - i > bestLength) {
      bestStart = i
      bestLength = end - i
    }
    i = end
  }
  const hex = (list: number[]) => list.map((word) => word.toString(16)).join(':')
  if (bestLength < 2) return hex(words)
  return `${hex(words.slice(0, bestStart))}::${hex(words.slice(bestStart + bestLength))}`
}

/** `addr/bits` (bits 0–32 or 0–128, decimal without leading zeros), or null; the address need not be masked. */
export function parseCidr(text: string): IpRange | null {
  const slash = text.lastIndexOf('/')
  if (slash < 0) return null
  const bytes = parseIp(text.slice(0, slash))
  const bitsText = text.slice(slash + 1)
  if (!bytes || !PREFIX_BITS.test(bitsText)) return null
  const bits = Number(bitsText)
  return bits <= bytes.length * 8 ? { bytes, bits } : null
}

/**
 * An address (`192.0.2.1`, a /32 or /128) or a prefix (`192.0.2.0/24`, need not be masked) as a range, or null when it
 * does not parse: the one parser of kept addresses, announced prefixes and ip or cidr values.
 */
export function parseAddressOrCidr(text: string): IpRange | null {
  if (text.includes('/')) return parseCidr(text)
  const bytes = parseIp(text)
  return bytes ? { bytes, bits: bytes.length * 8 } : null
}

/** The range with its host bits cleared. */
export function maskRange(range: IpRange): IpRange {
  const bytes = range.bytes.map((byte, i) => {
    const rest = range.bits - 8 * i
    if (rest >= 8) return byte
    if (rest <= 0) return 0
    return byte & ((0xff << (8 - rest)) & 0xff)
  })
  return { bytes, bits: range.bits }
}

/** `addr/bits` of the masked range. */
export function formatRange(range: IpRange): string {
  return `${formatIp(maskRange(range).bytes)}/${range.bits}`
}

/** Whether the first `bits` bits of two addresses of one family are equal. */
function samePrefix(a: IpBytes, b: IpBytes, bits: number): boolean {
  for (let i = 0, rest = bits; rest > 0; i++, rest -= 8) {
    const mask = rest >= 8 ? 0xff : (0xff << (8 - rest)) & 0xff
    if ((a[i]! & mask) !== (b[i]! & mask)) return false
  }
  return true
}

/** Whether `range` contains the address; an address of the other family never matches. */
export function rangeContains(range: IpRange, bytes: IpBytes): boolean {
  return range.bytes.length === bytes.length && samePrefix(range.bytes, bytes, range.bits)
}

/** Whether two ranges share an address; ranges of different families never do. */
export function rangesOverlap(a: IpRange, b: IpRange): boolean {
  return a.bytes.length === b.bytes.length && samePrefix(a.bytes, b.bytes, Math.min(a.bits, b.bits))
}

/** 2^(32 − bits): the number of addresses of an IPv4 prefix length. */
export function ipv4AddressCount(bits: number): number {
  return 2 ** (32 - bits)
}

/**
 * The client networks the opt-out submission limits key on: `net` = IPv4 /32 or IPv6 /64 (an IPv6 client controls a
 * whole /64), `block` = IPv4 /24 or IPv6 /48, as canonical `formatRange` strings. An IPv4-mapped IPv6 address counts as
 * its IPv4 address; an unparsable value gives `<value>/0` for both.
 */
export function clientNetworks(ip: string): { net: string; block: string } {
  const parsed = parseIp(ip)
  if (!parsed) return { net: `${ip}/0`, block: `${ip}/0` }
  const bytes = unmapIpv4(parsed)
  const v4 = bytes.length === 4
  return { net: formatRange({ bytes, bits: v4 ? 32 : 64 }), block: formatRange({ bytes, bits: v4 ? 24 : 48 }) }
}
