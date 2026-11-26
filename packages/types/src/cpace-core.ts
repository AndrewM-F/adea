// The CPace computation. Callers outside this package's tests use `./cpace`, which runs it only
// with fresh random scalars; the fixed-scalar entry point here exists for the draft's vectors.
//
// CPace, the balanced PAKE of draft-irtf-cfrg-cpace-21, cipher suite CPACE-RISTR255-SHA512, in
// initiator-responder mode, with the explicit key confirmation of its section 10.4.
//
// Two parties that share a short one-time code (PRS) derive the same strong key (ISK) without the
// code ever crossing the wire, and an attacker who watches or plays one side learns nothing it
// could test guesses against offline: each wrong guess costs one live run. Adea uses it to pair a
// machine running `adea serve --listen` with no account.
//
// This module is the draft and nothing more. The group is ristretto255 from @noble/curves (audited,
// RFC 9496 element derivation and encoding), the hash is SHA-512 from @noble/hashes. Every function
// below names the section it implements and is checked against the draft's own test vectors
// (Appendix A.1 to A.3 and B.3) in tests/cpace.test.ts. Nothing here is Adea-specific: what goes into
// CI, sid and AD is the caller's choice, as section 10.1 leaves it to the application.
//
// Known limitation (section 10.10): JavaScript BigInt arithmetic in the element derivation and the
// scalar multiplication is not guaranteed constant time, and the secret scalar and ISK cannot be
// zeroized; they live in closures until collected. Acceptable for pairing over a network, where
// a run is short and each guess is one live run.
import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha512 } from '@noble/hashes/sha2.js'

const Point = ristretto255.Point
type RistrettoPoint = InstanceType<typeof Point>

const encoder = new TextEncoder()

/** Section 8.3: the domain-separation identifier of G_Ristretto255. */
const DSI = encoder.encode('CPaceRistretto255')
/** Section 7.2: the ISK domain separator, G.DSI || b"_ISK". */
const DSI_ISK = encoder.encode('CPaceRistretto255_ISK')
/** Section 10.4: the prefix of the confirmation MAC key. */
const MAC_PREFIX = encoder.encode('CPaceMac')
/** Section 6.2: the input block size of SHA-512. */
const SHA512_BLOCK_BYTES = 128
/** Section 8.3: G_Ristretto255.field_size_bytes. */
const FIELD_SIZE_BYTES = 32
/** Section 8.3: G_Ristretto255.group_size_bits. */
const GROUP_SIZE_BITS = 252
/** Section 8.3: the public encoding of the neutral element, G.I. */
const NEUTRAL = new Uint8Array(FIELD_SIZE_BYTES)

/** A run must stop: the peer's share was not a valid group element, or confirmation failed. */
export class CpaceAbort extends Error {
  constructor(reason: string) {
    super(`CPace aborted: ${reason}`)
    this.name = 'CpaceAbort'
  }
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Appendix A.1.1: the LEB128 length of `data` followed by `data`. */
export function prependLen(data: Uint8Array): Uint8Array {
  const length: number[] = []
  let remaining = data.length
  for (;;) {
    length.push(remaining < 128 ? remaining : (remaining & 0x7f) + 0x80)
    remaining = Math.floor(remaining / 128)
    if (remaining === 0) break
  }
  return concat(Uint8Array.from(length), data)
}

/** Appendix A.1.3: each argument with its length prepended, concatenated. */
export function lvCat(...args: readonly Uint8Array[]): Uint8Array {
  return concat(...args.map(prependLen))
}

/** Appendix A.2: lv_cat(DSI, PRS, zero_bytes(len_zpad), CI, sid). */
export function generatorString(
  dsi: Uint8Array,
  prs: Uint8Array,
  ci: Uint8Array,
  sid: Uint8Array,
  sInBytes: number
): Uint8Array {
  const zpad = Math.max(0, sInBytes - 1 - prependLen(prs).length - prependLen(dsi).length)
  return lvCat(dsi, prs, new Uint8Array(zpad), ci, sid)
}

/** Appendix A.3.4: transcript_ir(Ya, ADa, Yb, ADb) = lv_cat(Ya, ADa) || lv_cat(Yb, ADb). */
export function transcriptIr(
  ya: Uint8Array,
  ada: Uint8Array,
  yb: Uint8Array,
  adb: Uint8Array
): Uint8Array {
  return concat(lvCat(ya, ada), lvCat(yb, adb))
}

/**
 * Section 8.3, G.calculate_generator: gen_str hashed to 2 * field_size_bytes, then the RFC 9496
 * element derivation. Returns the internal (decoded) point.
 */
function calculateGenerator(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array): RistrettoPoint {
  return elementDerivation(generatorHash(prs, ci, sid))
}

/** RFC 9496 section 4.3.4 element derivation; the hasher's type leaves it optional. */
const elementDerivation = (() => {
  const derive = ristretto255_hasher.deriveToCurve
  if (!derive) throw new Error('@noble/curves has no ristretto255 element derivation')
  return (bytes: Uint8Array) => derive.call(ristretto255_hasher, bytes) as RistrettoPoint
})()

/** The generator's public encoding, for the B.3.1 test vector. */
export function encodedGenerator(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array): Uint8Array {
  return calculateGenerator(prs, ci, sid).toBytes()
}

function scalarFromLittleEndian(bytes: Uint8Array): bigint {
  let value = 0n
  for (let index = bytes.length - 1; index >= 0; index -= 1)
    value = (value << 8n) | BigInt(bytes[index]!)
  return value
}

/**
 * Section 8.3, G.sample_scalar (the recommended method): group_size_bytes random octets with the
 * bits above group_size_bits cleared, read little-endian. The result is below 2^252, so below the
 * group order. Zero, which the group cannot multiply by, is drawn again; its chance is 2^-252.
 */
function sampleScalar(random: (length: number) => Uint8Array): bigint {
  for (;;) {
    const bytes = random(FIELD_SIZE_BYTES)
    if (bytes.length !== FIELD_SIZE_BYTES)
      throw new Error('random source returned the wrong length')
    const cleared = Uint8Array.from(bytes)
    // 252 bits = 31 whole octets and the low 4 bits of the last one.
    cleared[FIELD_SIZE_BYTES - 1]! &= (1 << (GROUP_SIZE_BITS - 8 * (FIELD_SIZE_BYTES - 1))) - 1
    const scalar = scalarFromLittleEndian(cleared)
    if (scalar !== 0n) return scalar
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let difference = 0
  for (let index = 0; index < a.length; index += 1) difference |= a[index]! ^ b[index]!
  return difference === 0
}

/**
 * Section 8.3, G.scalar_mult_vfy, for the B.3.10 and B.3.11 vectors only: a raw Diffie-Hellman
 * step that has no place outside a run.
 */
export function scalarMultVfyForVectors(
  scalarLittleEndian: Uint8Array,
  encoded: Uint8Array
): Uint8Array {
  return scalarMultVfyBig(checkedVectorScalar(scalarLittleEndian), encoded)
}

/** A fixed scalar from a test vector: exactly 32 octets, below 2^252, not zero. */
function checkedVectorScalar(bytes: Uint8Array): bigint {
  if (bytes.length !== FIELD_SIZE_BYTES || (bytes[FIELD_SIZE_BYTES - 1]! & 0xf0) !== 0)
    throw new Error('a vector scalar is 32 octets below 2^252')
  const scalar = scalarFromLittleEndian(bytes)
  if (scalar === 0n) throw new Error('the scalar must not be zero')
  return scalar
}

function scalarMultVfyBig(scalar: bigint, encoded: Uint8Array): Uint8Array {
  let point: RistrettoPoint
  try {
    point = Point.fromBytes(encoded)
  } catch {
    return NEUTRAL
  }
  if (point.is0()) return NEUTRAL
  return point.multiply(scalar).toBytes()
}

/** What one party holds for one run. CI and sid must match on both sides; AD is its own. */
export type CpaceInput = Readonly<{
  /** The shared secret (the one-time code). */
  prs: Uint8Array
  /** Channel identifier: party identities and anything else both sides know. Default b"". */
  ci?: Uint8Array
  /** Session identifier, fresh for every run. Default b"". */
  sid?: Uint8Array
  /** This party's associated data, sent in the clear with its share. Default b"". */
  ad?: Uint8Array
}>

/** One party's half of a run: the share it sends, and the step that finishes the run. */
export type CpaceParty = Readonly<{
  /** Y = scalar_mult(y, g), the public share to send with `ad`. */
  share: Uint8Array
  ad: Uint8Array
  /**
   * Section 7.2: K = scalar_mult_vfy(y, peer share), abort if K = G.I, then
   * ISK = H.hash(lv_cat(G.DSI || b"_ISK", sid, K) || transcript_ir(Ya, ADa, Yb, ADb)).
   * K is never returned (section 10.3). A peer share equal to this party's own is refused: it is
   * this party's message reflected back (section 10.1.2). Callable once.
   */
  finish(peer: Readonly<{ share: Uint8Array; ad?: Uint8Array }>): CpaceConfirmation
}>

/**
 * A run waiting on section 10.4's explicit confirmation. The ISK is released only by a correct
 * peer tag, so no caller can use a key the peer never confirmed.
 */
type CpaceConfirmation = Readonly<{
  /** This party's confirmation tag, Ta or Tb, to send to the peer. */
  confirmation: Uint8Array
  /**
   * Checks the peer's tag and returns the ISK, or throws CpaceAbort. Callable once. Run the ISK
   * through a KDF before use (section 10.3).
   */
  verifyPeer(tag: Uint8Array): Uint8Array
}>

/** What `startWithScalar` needs beyond the input: the scalar, fixed or freshly sampled. */
type ScalarSource = Readonly<{ fixed: Uint8Array } | { random: (length: number) => Uint8Array }>

function copied(value: Uint8Array | undefined): Uint8Array {
  return value === undefined ? new Uint8Array(0) : Uint8Array.from(value)
}

/** One party's side with the scalar from `source`. The core of `startCpace` and the vectors. */
export function startWithScalar(
  role: 'initiator' | 'responder',
  input: CpaceInput,
  source: ScalarSource
): CpaceParty {
  if (input.prs.length === 0) throw new Error('CPace needs a non-empty shared secret')
  const prs = Uint8Array.from(input.prs)
  const ci = copied(input.ci)
  const sid = copied(input.sid)
  const ad = copied(input.ad)
  const generator = calculateGenerator(prs, ci, sid)
  const scalar = 'fixed' in source ? checkedVectorScalar(source.fixed) : sampleScalar(source.random)
  // Section 8.3, G.scalar_mult: encode(y * _g).
  const share = generator.multiply(scalar).toBytes()
  let finished = false
  return {
    share,
    ad,
    finish(peerInput) {
      if (finished) throw new Error('a CPace party finishes once')
      finished = true
      const peerShare = Uint8Array.from(peerInput.share)
      const peerAd = copied(peerInput.ad)
      if (sameBytes(peerShare, share)) throw new CpaceAbort("the peer share is this party's own")
      const k = scalarMultVfyBig(scalar, peerShare)
      if (sameBytes(k, NEUTRAL)) throw new CpaceAbort('the peer share is not a valid element')
      const transcript =
        role === 'initiator'
          ? transcriptIr(share, ad, peerShare, peerAd)
          : transcriptIr(peerShare, peerAd, share, ad)
      const isk = sha512(iskPreimage(sid, k, transcript))
      // Section 10.4: mac_key = H.hash(b"CPaceMac" || sid || ISK); each party tags lv_cat(Y, AD)
      // of the message it sent.
      const macKey = sha512(concat(MAC_PREFIX, sid, isk))
      const confirmation = hmac(sha512, macKey, lvCat(share, ad))
      const expected = hmac(sha512, macKey, lvCat(peerShare, peerAd))
      let verified = false
      return {
        confirmation,
        verifyPeer(tag) {
          if (verified) throw new Error('a CPace confirmation is checked once')
          verified = true
          if (!sameBytes(tag, expected)) throw new CpaceAbort('the peer confirmation is wrong')
          return isk
        },
      }
    },
  }
}

/** Section 7.2: lv_cat(G.DSI || b"_ISK", sid, K) || transcript, hashed to the ISK. */
export function iskPreimage(sid: Uint8Array, k: Uint8Array, transcript: Uint8Array): Uint8Array {
  return concat(lvCat(DSI_ISK, sid, k), transcript)
}

/** Section 8.3: gen_str hashed to 2 * field_size_bytes (SHA-512 gives exactly 64). */
export function generatorHash(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array): Uint8Array {
  return sha512(generatorString(DSI, prs, ci, sid, SHA512_BLOCK_BYTES))
}
