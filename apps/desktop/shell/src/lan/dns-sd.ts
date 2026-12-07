// The few DNS message shapes multicast DNS service discovery needs (RFC 6762, RFC 6763): a PTR
// question for a service type, and answers made of PTR, SRV, TXT, A and AAAA records. Nothing else
// is encoded, and anything else in a packet is skipped by its length.
//
// Packets come from anyone on the network, so decoding is defensive: every read is bounds-checked,
// compressed names may only point backwards and at most MAX_POINTERS times, and a packet that is
// malformed anywhere decodes to null rather than to a partial answer.

export const MDNS_PORT = 5353
export const MDNS_IPV4 = '224.0.0.251'

export const TYPE_A = 1
export const TYPE_PTR = 12
export const TYPE_TXT = 16
export const TYPE_AAAA = 28
export const TYPE_SRV = 33
export const TYPE_ANY = 255
const CLASS_IN = 1
/** The cache-flush bit on a record's class, and the unicast-response bit on a question's. */
const CLASS_TOP_BIT = 0x8000

/** mDNS packets stay under the IPv4 Ethernet payload with room to spare (RFC 6762 §17). */
const MAX_PACKET = 9_000
const MAX_POINTERS = 16
const MAX_NAME = 255
const MAX_RECORDS = 64

export type DnsQuestion = Readonly<{ name: string; type: number }>

export type DnsRecord =
  | Readonly<{ type: typeof TYPE_PTR; name: string; ttl: number; target: string }>
  | Readonly<{
      type: typeof TYPE_SRV
      name: string
      ttl: number
      port: number
      target: string
    }>
  | Readonly<{ type: typeof TYPE_TXT; name: string; ttl: number; entries: readonly string[] }>
  | Readonly<{ type: typeof TYPE_A; name: string; ttl: number; address: string }>
  | Readonly<{ type: typeof TYPE_AAAA; name: string; ttl: number; address: string }>

export type DnsMessage = Readonly<{
  id: number
  response: boolean
  questions: readonly DnsQuestion[]
  /** Answers and additional records together: discovery treats them alike. */
  records: readonly DnsRecord[]
}>

/** Names compare case-insensitively in DNS; they are kept lower case here. */
export function normalName(name: string): string {
  return name.toLowerCase().replace(/\.$/, '')
}

// ─── Encoding ────────────────────────────────────────────────────────────────

function encodeName(name: string): number[] {
  const bytes: number[] = []
  const encoder = new TextEncoder()
  for (const label of normalName(name).split('.')) {
    if (label === '') continue
    const raw = encoder.encode(label)
    if (raw.length > 63) throw new Error('DNS label too long')
    bytes.push(raw.length, ...raw)
  }
  bytes.push(0)
  if (bytes.length > MAX_NAME) throw new Error('DNS name too long')
  return bytes
}

function u16(value: number): number[] {
  return [(value >> 8) & 0xff, value & 0xff]
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

function ipv4Bytes(address: string): number[] {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    throw new Error('not an IPv4 address')
  return parts
}

function ipv6Bytes(address: string): number[] {
  const [head = '', tail] = address.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
  if (groups.length !== 8) throw new Error('not an IPv6 address')
  return groups.flatMap((group) => {
    const value = Number.parseInt(group, 16)
    if (!/^[0-9a-f]{1,4}$/i.test(group) || Number.isNaN(value))
      throw new Error('not an IPv6 address')
    return u16(value)
  })
}

function rdataOf(record: DnsRecord): number[] {
  switch (record.type) {
    case TYPE_PTR:
      return encodeName(record.target)
    case TYPE_SRV:
      return [...u16(0), ...u16(0), ...u16(record.port), ...encodeName(record.target)]
    case TYPE_TXT: {
      const encoder = new TextEncoder()
      const out: number[] = []
      for (const entry of record.entries) {
        const raw = encoder.encode(entry)
        if (raw.length > 255) throw new Error('TXT entry too long')
        out.push(raw.length, ...raw)
      }
      return out.length === 0 ? [0] : out
    }
    case TYPE_A:
      return ipv4Bytes(record.address)
    case TYPE_AAAA:
      return ipv6Bytes(record.address)
  }
}

export function encodeMessage(
  message: Readonly<{
    id?: number
    response: boolean
    questions?: readonly DnsQuestion[]
    answers?: readonly DnsRecord[]
    additionals?: readonly DnsRecord[]
    /** Asks for the answer by unicast (the QU bit, RFC 6762 §5.4). */
    unicastResponse?: boolean
  }>
): Uint8Array {
  const questions = message.questions ?? []
  const answers = message.answers ?? []
  const additionals = message.additionals ?? []
  const bytes: number[] = [
    ...u16(message.id ?? 0),
    // A response is authoritative (QR and AA set); a query has no flags.
    ...u16(message.response ? 0x8400 : 0),
    ...u16(questions.length),
    ...u16(answers.length),
    ...u16(0),
    ...u16(additionals.length),
  ]
  for (const question of questions)
    bytes.push(
      ...encodeName(question.name),
      ...u16(question.type),
      ...u16(CLASS_IN | (message.unicastResponse ? CLASS_TOP_BIT : 0))
    )
  for (const record of [...answers, ...additionals]) {
    const rdata = rdataOf(record)
    // Records about this machine's own names are unique to it: the cache-flush bit says so.
    const flush = record.type === TYPE_PTR ? 0 : CLASS_TOP_BIT
    bytes.push(
      ...encodeName(record.name),
      ...u16(record.type),
      ...u16(CLASS_IN | flush),
      ...u32(record.ttl),
      ...u16(rdata.length),
      ...rdata
    )
  }
  if (bytes.length > MAX_PACKET) throw new Error('mDNS packet too large')
  return Uint8Array.from(bytes)
}

// ─── Decoding ────────────────────────────────────────────────────────────────

class Malformed extends Error {}

function readName(packet: Uint8Array, start: number): { name: string; next: number } {
  const labels: string[] = []
  const decoder = new TextDecoder('utf-8', { fatal: false })
  let offset = start
  let next: number | undefined
  let pointers = 0
  let length = 0
  for (;;) {
    if (offset >= packet.length) throw new Malformed()
    const size = packet[offset]!
    if (size === 0) {
      offset += 1
      break
    }
    if ((size & 0xc0) === 0xc0) {
      if (offset + 1 >= packet.length) throw new Malformed()
      const target = ((size & 0x3f) << 8) | packet[offset + 1]!
      // Only backwards, and only so often: a loop or a forward jump is refused.
      if (target >= offset || (pointers += 1) > MAX_POINTERS) throw new Malformed()
      next ??= offset + 2
      offset = target
      continue
    }
    if ((size & 0xc0) !== 0) throw new Malformed()
    if (offset + 1 + size > packet.length) throw new Malformed()
    length += size + 1
    if (length > MAX_NAME) throw new Malformed()
    labels.push(decoder.decode(packet.subarray(offset + 1, offset + 1 + size)))
    offset += 1 + size
  }
  return { name: normalName(labels.join('.')), next: next ?? offset }
}

function readU16(packet: Uint8Array, offset: number): number {
  if (offset + 2 > packet.length) throw new Malformed()
  return (packet[offset]! << 8) | packet[offset + 1]!
}

function readU32(packet: Uint8Array, offset: number): number {
  return readU16(packet, offset) * 0x10000 + readU16(packet, offset + 2)
}

function readRecord(
  packet: Uint8Array,
  start: number
): { record: DnsRecord | undefined; next: number } {
  const { name, next: afterName } = readName(packet, start)
  const type = readU16(packet, afterName)
  const ttl = readU32(packet, afterName + 4)
  const length = readU16(packet, afterName + 8)
  const rdata = afterName + 10
  const end = rdata + length
  if (end > packet.length) throw new Malformed()
  let record: DnsRecord | undefined
  switch (type) {
    case TYPE_PTR:
      record = { type, name, ttl, target: readName(packet, rdata).name }
      break
    case TYPE_SRV:
      if (length < 7) throw new Malformed()
      record = {
        type,
        name,
        ttl,
        port: readU16(packet, rdata + 4),
        target: readName(packet, rdata + 6).name,
      }
      break
    case TYPE_TXT: {
      const entries: string[] = []
      const decoder = new TextDecoder('utf-8', { fatal: false })
      let offset = rdata
      while (offset < end) {
        const size = packet[offset]!
        if (offset + 1 + size > end) throw new Malformed()
        if (size > 0) entries.push(decoder.decode(packet.subarray(offset + 1, offset + 1 + size)))
        offset += 1 + size
      }
      record = { type, name, ttl, entries }
      break
    }
    case TYPE_A:
      if (length !== 4) throw new Malformed()
      record = { type, name, ttl, address: Array.from(packet.subarray(rdata, end)).join('.') }
      break
    case TYPE_AAAA: {
      if (length !== 16) throw new Malformed()
      const groups: string[] = []
      for (let index = 0; index < 16; index += 2)
        groups.push(readU16(packet, rdata + index).toString(16))
      record = { type, name, ttl, address: groups.join(':') }
      break
    }
    default:
      record = undefined
  }
  return { record, next: end }
}

/** Decodes one packet; null when it is malformed anywhere or too large to be mDNS. */
export function decodeMessage(packet: Uint8Array): DnsMessage | null {
  if (packet.length < 12 || packet.length > MAX_PACKET) return null
  try {
    const id = readU16(packet, 0)
    const flags = readU16(packet, 2)
    const counts = [4, 6, 8, 10].map((offset) => readU16(packet, offset))
    const [questionCount = 0, answerCount = 0, authorityCount = 0, additionalCount = 0] = counts
    if (questionCount + answerCount + authorityCount + additionalCount > MAX_RECORDS) return null
    let offset = 12
    const questions: DnsQuestion[] = []
    for (let index = 0; index < questionCount; index += 1) {
      const { name, next } = readName(packet, offset)
      questions.push({ name, type: readU16(packet, next) })
      readU16(packet, next + 2)
      offset = next + 4
    }
    const records: DnsRecord[] = []
    for (let index = 0; index < answerCount + authorityCount + additionalCount; index += 1) {
      const { record, next } = readRecord(packet, offset)
      // Authority records are a probe's tie-break, not answers.
      const authority = index >= answerCount && index < answerCount + authorityCount
      if (record && !authority) records.push(record)
      offset = next
    }
    return { id, response: (flags & 0x8000) !== 0, questions, records }
  } catch (error) {
    if (error instanceof Malformed) return null
    throw error
  }
}

/** A TXT record's `key=value` entries as a map; keys are case-insensitive, the first one wins. */
export function txtAttributes(entries: readonly string[]): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>()
  for (const entry of entries) {
    const equals = entry.indexOf('=')
    const key = (equals < 0 ? entry : entry.slice(0, equals)).toLowerCase()
    if (key === '' || attributes.has(key)) continue
    attributes.set(key, equals < 0 ? '' : entry.slice(equals + 1))
  }
  return attributes
}
