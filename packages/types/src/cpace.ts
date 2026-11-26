// CPace (draft-irtf-cfrg-cpace-21, CPACE-RISTR255-SHA512, initiator-responder, with section 10.4
// key confirmation) for callers: every run draws a fresh random scalar, and the key is released
// only once the peer's confirmation checks out. The computation and its vector-only entry points
// are in ./cpace-core.
//
// What the caller must do (section 10 of the draft):
// - Use a fresh sid every run, built from random nonces of both sides exchanged beforehand.
// - Put both party identities and roles in CI, initiator first, plus the protocol version.
// - Never run both roles for the same (PRS, sid) on one device.
// - Exchange and verify both confirmation tags before using the key, and abort on any failure.
// - Run the ISK through a KDF (HKDF-SHA512 with a context label); never log the ISK or the tags.
// - Burn a one-time code after a few failed runs: each failed run is one online guess.
// - Encode a typed code canonically (fixed case and alphabet) so both sides hash the same bytes.
import { randomBytes } from '@noble/hashes/utils.js'

import { startWithScalar, type CpaceInput, type CpaceParty } from './cpace-core'

export { CpaceAbort } from './cpace-core'
export type { CpaceInput, CpaceParty } from './cpace-core'

/** Starts one party's side of a run with a fresh random scalar (section 8.3, G.sample_scalar). */
export function startCpace(role: 'initiator' | 'responder', input: CpaceInput): CpaceParty {
  return startWithScalar(role, input, { random: randomBytes })
}
