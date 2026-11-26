// CPace against draft-irtf-cfrg-cpace-21's own test vectors: the string functions of Appendix A.1
// to A.3, and the CPACE-RISTR255-SHA512 run of Appendix B.3 (generator, both shares, K through
// scalar_mult_vfy, the initiator-responder ISK, valid and invalid scalar_mult_vfy inputs). The
// confirmation of section 10.4 has no vectors in the draft; it is checked for agreement and for
// rejecting any other tag.
import { describe, expect, test } from 'bun:test'

import { CpaceAbort, startCpace } from '../src/cpace'
import {
  encodedGenerator,
  generatorHash,
  generatorString,
  iskPreimage,
  lvCat,
  prependLen,
  scalarMultVfyForVectors as scalarMultVfy,
  startWithScalar,
  transcriptIr,
} from '../src/cpace-core'
import { ristretto255 } from '@noble/curves/ed25519.js'

const hex = (value: string) => Uint8Array.from(Buffer.from(value.replace(/\s+/g, ''), 'hex'))
const toHex = (value: Uint8Array) => Buffer.from(value).toString('hex')
const bytes = (value: string) => new TextEncoder().encode(value)
const range = (length: number) => Uint8Array.from({ length }, (_, index) => index)

describe('Appendix A: string functions', () => {
  test('A.1.2 prepend_len', () => {
    expect(toHex(prependLen(new Uint8Array(0)))).toBe('00')
    expect(toHex(prependLen(bytes('1234')))).toBe('0431323334')
    expect(toHex(prependLen(range(127)))).toBe(`7f${toHex(range(127))}`)
    expect(toHex(prependLen(range(128)))).toBe(`8001${toHex(range(128))}`)
  })

  test('A.1.4 lv_cat', () => {
    expect(toHex(lvCat(bytes('1234'), bytes('5'), new Uint8Array(0), bytes('678')))).toBe(
      '043132333401350003363738'
    )
  })

  test('A.3.5 transcript_ir', () => {
    expect(toHex(transcriptIr(bytes('123'), bytes('PartyA'), bytes('234'), bytes('PartyB')))).toBe(
      '03313233065061727479410332333406506172747942'
    )
    expect(
      toHex(transcriptIr(bytes('3456'), bytes('PartyA'), bytes('2345'), bytes('PartyB')))
    ).toBe('043334353606506172747941043233343506506172747942')
  })
})

// Appendix B.3 inputs.
const PRS = bytes('Password')
const CI = hex('0b415f696e69746961746f720b425f726573706f6e646572')
const SID = hex('7e4b4791d6a8ef019b936c79fb7f2c57')
const YA = hex('da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08')
const YB = hex('d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d')
const SHARE_A = hex('d6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157')
const SHARE_B = hex('3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258')
const K = '80b69a8a76457ab6a4d7f887a4bf6b55a2f80ac19c333f917a05fc9887c8b40f'
const ISK_IR =
  'b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd' +
  '2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447'

describe('Appendix B.3: CPACE-RISTR255-SHA512', () => {
  test('B.3.1 generator string and generator', () => {
    const genStr = generatorString(bytes('CPaceRistretto255'), PRS, CI, SID, 128)
    expect(genStr.length).toBe(170)
    expect(toHex(genStr)).toBe(
      '11435061636552697374726574746f3235350850617373776f726464' +
        '00'.repeat(100) +
        '180b415f696e69746961746f720b425f726573706f6e646572107e4b4791d6a8ef019b936c79fb7f2c57'
    )
    expect(toHex(generatorHash(PRS, CI, SID))).toBe(
      'da6d3ddc8802fca9058755ffd3ebde08a9c2c74945901a258482a288b6663af0' +
        '6bf645c93cd1c51512307199c80e84908916d983b34af77205f90851a657ee27'
    )
    expect(toHex(encodedGenerator(PRS, CI, SID))).toBe(
      '222b6b195fe84b1652badb6f6a3ae3d24341e7306967f0b8115b40d5698c7e56'
    )
  })

  test('B.3.2 to B.3.5 shares, K, transcript, ISK preimage and the initiator-responder ISK', () => {
    const a = startWithScalar(
      'initiator',
      { prs: PRS, ci: CI, sid: SID, ad: bytes('ADa') },
      { fixed: YA }
    )
    const b = startWithScalar(
      'responder',
      { prs: PRS, ci: CI, sid: SID, ad: bytes('ADb') },
      { fixed: YB }
    )
    expect(toHex(a.share)).toBe(toHex(SHARE_A))
    expect(toHex(b.share)).toBe(toHex(SHARE_B))
    expect(toHex(scalarMultVfy(YA, SHARE_B))).toBe(K)
    expect(toHex(scalarMultVfy(YB, SHARE_A))).toBe(K)
    const transcript = transcriptIr(SHARE_A, bytes('ADa'), SHARE_B, bytes('ADb'))
    expect(toHex(transcript)).toBe(
      '20d6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b915703414461' +
        '203ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f725803414462'
    )
    expect(toHex(iskPreimage(SID, hex(K), transcript))).toBe(
      '15435061636552697374726574746f3235355f49534b107e4b4791d6a8ef019b936c79fb7f2c57' +
        `20${K}` +
        toHex(transcript)
    )
    const atA = a.finish({ share: b.share, ad: b.ad })
    const atB = b.finish({ share: a.share, ad: a.ad })
    // Section 10.4: the two tags differ, and each side's ISK is released by the other's tag.
    expect(toHex(atA.confirmation)).not.toBe(toHex(atB.confirmation))
    expect(toHex(atA.verifyPeer(atB.confirmation))).toBe(ISK_IR)
    expect(toHex(atB.verifyPeer(atA.confirmation))).toBe(ISK_IR)
    expect(() => atA.verifyPeer(atB.confirmation)).toThrow('checked once')
  })

  test('a wrong confirmation releases no key', () => {
    const a = startWithScalar(
      'initiator',
      { prs: PRS, ci: CI, sid: SID, ad: bytes('ADa') },
      { fixed: YA }
    )
    const b = startWithScalar(
      'responder',
      { prs: PRS, ci: CI, sid: SID, ad: bytes('ADb') },
      { fixed: YB }
    )
    const atA = a.finish({ share: b.share, ad: b.ad })
    expect(() => atA.verifyPeer(atA.confirmation)).toThrow(CpaceAbort)
  })

  test('B.3.10 scalar_mult_vfy with a valid input', () => {
    const s = hex('7cd0e075fa7955ba52c02759a6c90dbbfc10e6d40aea8d283e407d88cf538a05')
    const x = hex('2c3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c')
    expect(toHex(scalarMultVfy(s, x))).toBe(
      '7c13645fe790a468f62c39beb7388e541d8405d1ade69d1778c5fe3e7f6b600e'
    )
  })

  test('B.3.11 invalid inputs give G.I and abort the run', () => {
    const s = hex('7cd0e075fa7955ba52c02759a6c90dbbfc10e6d40aea8d283e407d88cf538a05')
    const notAnElement = hex('2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c')
    const neutral = new Uint8Array(32)
    expect(toHex(scalarMultVfy(s, notAnElement))).toBe('00'.repeat(32))
    expect(toHex(scalarMultVfy(s, neutral))).toBe('00'.repeat(32))
    const tooLong = new Uint8Array(33)
    const highBit = Uint8Array.from(SHARE_B)
    highBit[31]! |= 0x80
    for (const role of ['initiator', 'responder'] as const)
      for (const share of [notAnElement, neutral, new Uint8Array(31), tooLong, highBit]) {
        const party = startCpace(role, { prs: PRS, ci: CI, sid: SID })
        expect(() => party.finish({ share })).toThrow(CpaceAbort)
      }
  })
})

/** One run where B may hold a different code, CI or sid than A. */
function freshRun(codeB: string, ciB = CI, sidB = SID) {
  const a = startCpace('initiator', { prs: bytes('K7Q2-9XMD'), ci: CI, sid: SID, ad: bytes('a') })
  const b = startCpace('responder', { prs: bytes(codeB), ci: ciB, sid: sidB, ad: bytes('b') })
  return {
    atA: a.finish({ share: b.share, ad: b.ad }),
    atB: b.finish({ share: a.share, ad: a.ad }),
  }
}

describe('a run with fresh scalars', () => {
  test('the same code agrees; a different code, CI or sid does not', () => {
    const same = freshRun('K7Q2-9XMD')
    expect(toHex(same.atB.verifyPeer(same.atA.confirmation))).toBe(
      toHex(same.atA.verifyPeer(same.atB.confirmation))
    )
    for (const other of [
      freshRun('K7Q2-9XME'),
      freshRun('K7Q2-9XMD', bytes('x')),
      freshRun('K7Q2-9XMD', CI, bytes('y')),
    ])
      expect(() => other.atB.verifyPeer(other.atA.confirmation)).toThrow(CpaceAbort)
  })

  test('associated data the peer did not send fails confirmation', () => {
    const a = startCpace('initiator', { prs: PRS, sid: SID, ad: bytes('a') })
    const b = startCpace('responder', { prs: PRS, sid: SID, ad: bytes('b') })
    const atA = a.finish({ share: b.share, ad: bytes('forged') })
    const atB = b.finish({ share: a.share, ad: a.ad })
    expect(() => atA.verifyPeer(atB.confirmation)).toThrow(CpaceAbort)
    expect(() => atB.verifyPeer(atA.confirmation)).toThrow(CpaceAbort)
  })

  test("a party's own share reflected back is refused", () => {
    const a = startCpace('initiator', { prs: PRS, sid: SID, ad: bytes('a') })
    expect(() => a.finish({ share: a.share, ad: a.ad })).toThrow(CpaceAbort)
  })

  test('an empty secret and malformed vector scalars are refused', () => {
    expect(() => startCpace('initiator', { prs: new Uint8Array(0) })).toThrow('non-empty')
    expect(() => startWithScalar('initiator', { prs: PRS }, { fixed: Uint8Array.of(1) })).toThrow(
      '32 octets'
    )
    const high = new Uint8Array(32)
    high[31] = 0x10
    expect(() => startWithScalar('initiator', { prs: PRS }, { fixed: high })).toThrow('32 octets')
    expect(() => startWithScalar('initiator', { prs: PRS }, { fixed: new Uint8Array(32) })).toThrow(
      'zero'
    )
  })

  test('sample_scalar clears the bits above 252 and draws again on zero', () => {
    const empty = new Uint8Array(0)
    const generator = ristretto255.Point.fromBytes(encodedGenerator(PRS, empty, empty))
    const top = startWithScalar(
      'initiator',
      { prs: PRS },
      { random: () => new Uint8Array(32).fill(0xff) }
    )
    expect(toHex(top.share)).toBe(toHex(generator.multiply(2n ** 252n - 1n).toBytes()))
    const two = new Uint8Array(32)
    two[0] = 2
    const draws = [new Uint8Array(32), two]
    const redrawn = startWithScalar('initiator', { prs: PRS }, { random: () => draws.shift()! })
    expect(draws).toHaveLength(0)
    expect(toHex(redrawn.share)).toBe(toHex(generator.multiply(2n).toBytes()))
  })

  test('a party finishes once, fresh scalars give fresh shares, and inputs are copied', () => {
    const ad = bytes('a')
    const party = startCpace('initiator', { prs: PRS, ad })
    ad[0] = 0
    expect(toHex(party.ad)).toBe(toHex(bytes('a')))
    const a = startCpace('initiator', { prs: PRS })
    const b = startCpace('responder', { prs: PRS })
    expect(toHex(a.share)).not.toBe(toHex(startCpace('initiator', { prs: PRS }).share))
    a.finish({ share: b.share })
    expect(() => a.finish({ share: b.share })).toThrow('finishes once')
  })
})
