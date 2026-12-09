import { formatIp, ipv4AddressCount, type IpBytes, type IpRange, maskRange, parseCidr } from '#shared/utils/ip'
import { OPT_OUT_SHORT_IPV6_PREFIX } from '#shared/utils/opt-out-targets'

// Prefix arithmetic of the blocklist (docs/api.md tag opt-outs): address ranges as inclusive BigInt intervals of one
// family, merged, subtracted and turned back into the minimal set of canonical CIDRs. Server-only (BigInt over 128-bit
// IPv6 addresses); the compile, the aggregate caps and the check build on it.

/** An inclusive address interval of one family. */
export interface Interval {
  start: bigint
  end: bigint
}

function bytesToBigInt(bytes: IpBytes): bigint {
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  return value
}

function bigIntToBytes(value: bigint, length: number): IpBytes {
  const bytes = new Array<number>(length)
  let rest = value
  for (let i = length - 1; i >= 0; i--) {
    bytes[i] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return bytes
}

/** The interval of a range (its host bits cleared). */
export function rangeToInterval(range: IpRange): Interval {
  const width = range.bytes.length * 8
  const start = bytesToBigInt(maskRange(range).bytes)
  return { start, end: start + (1n << BigInt(width - range.bits)) - 1n }
}

/** The intervals of CIDR strings, per family; unparsable entries are skipped. */
export function intervalsOf(prefixes: readonly string[]): { v4: Interval[]; v6: Interval[] } {
  const v4: Interval[] = []
  const v6: Interval[] = []
  for (const prefix of prefixes) {
    const range = parseCidr(prefix)
    if (!range) continue
    ;(range.bytes.length === 4 ? v4 : v6).push(rangeToInterval(range))
  }
  return { v4, v6 }
}

/** Sorted by start, overlapping and adjacent intervals (next.start ≤ current.end + 1) merged. */
export function mergeIntervals(list: readonly Interval[]): Interval[] {
  const sorted = [...list].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
  const merged: Interval[] = []
  for (const interval of sorted) {
    const last = merged.at(-1)
    if (last && interval.start <= last.end + 1n) {
      if (interval.end > last.end) last.end = interval.end
    } else {
      merged.push({ start: interval.start, end: interval.end })
    }
  }
  return merged
}

/** The parts of `list` outside every interval of `remove`. */
export function subtractIntervals(list: readonly Interval[], remove: readonly Interval[]): Interval[] {
  const holes = mergeIntervals(remove)
  const result: Interval[] = []
  let h = 0
  for (const interval of mergeIntervals(list)) {
    let start = interval.start
    // Holes are sorted and disjoint, and so are the merged intervals: a hole that ends before this interval ends before
    // every later one too.
    while (h < holes.length && holes[h]!.end < start) h++
    let i = h
    while (start <= interval.end) {
      const hole = holes[i]
      if (!hole || hole.start > interval.end) {
        result.push({ start, end: interval.end })
        break
      }
      if (hole.start > start) result.push({ start, end: hole.start - 1n })
      start = hole.end + 1n
      i++
    }
  }
  return result
}

/** ⌊log2(value)⌋ of a positive value. */
function floorLog2(value: bigint): number {
  return value.toString(2).length - 1
}

/** The number of trailing zero bits of `value` (`width` for 0). */
function trailingZeros(value: bigint, width: number): number {
  return value === 0n ? width : floorLog2(value & -value)
}

/** The minimal CIDR cover of merged intervals, ascending, as canonical strings with a length (`/32` and `/128` too). */
export function intervalsToCidrs(list: readonly Interval[], family: 4 | 6): string[] {
  const width = family === 4 ? 32 : 128
  const length = width / 8
  const cidrs: string[] = []
  for (const interval of list) {
    let start = interval.start
    while (start <= interval.end) {
      // The largest block that is aligned at `start` and ends inside the interval.
      const hostBits = Math.min(trailingZeros(start, width), floorLog2(interval.end - start + 1n))
      cidrs.push(`${formatIp(bigIntToBytes(start, length))}/${width - hostBits}`)
      start += 1n << BigInt(hostBits)
    }
  }
  return cidrs
}

/** The minimal canonical CIDR lists covering `prefixes`, per family, ascending. */
export function aggregate(prefixes: readonly string[]): { v4: string[]; v6: string[] } {
  const { v4, v6 } = intervalsOf(prefixes)
  return { v4: intervalsToCidrs(mergeIntervals(v4), 4), v6: intervalsToCidrs(mergeIntervals(v6), 6) }
}

/** Whether every interval of `inner` lies inside the union of `outer`. */
export function isCovered(inner: readonly Interval[], outer: readonly Interval[]): boolean {
  const covering = mergeIntervals(outer)
  let o = 0
  for (const interval of mergeIntervals(inner)) {
    while (o < covering.length && covering[o]!.end < interval.start) o++
    const candidate = covering[o]
    // Merged outer intervals are disjoint and not adjacent, so a covered interval lies inside exactly one of them.
    if (!candidate || candidate.start > interval.start || candidate.end < interval.end) return false
  }
  return true
}

/** The number of IPv4 addresses of canonical IPv4 CIDRs (overlaps counted twice; pass aggregated lists). */
export function ipv4AddressTotal(v4Cidrs: readonly string[]): number {
  let total = 0
  for (const cidr of v4Cidrs) {
    const range = parseCidr(cidr)
    if (range && range.bytes.length === 4) total += ipv4AddressCount(range.bits)
  }
  return total
}

/** The number of IPv6 CIDRs shorter than /32 (OPT_OUT_SHORT_IPV6_PREFIX). */
export function shortIpv6Count(v6Cidrs: readonly string[]): number {
  let count = 0
  for (const cidr of v6Cidrs) {
    const range = parseCidr(cidr)
    if (range && range.bytes.length === 16 && range.bits < OPT_OUT_SHORT_IPV6_PREFIX) count++
  }
  return count
}
