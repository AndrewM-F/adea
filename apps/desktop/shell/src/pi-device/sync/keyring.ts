// The keyring sync entries and requests are checked against: the one relay-keyring.ts verifies
// against the pinned primary device. A device never accepts a revision older than one it already
// accepted, so Adea cannot hand back a keyring from before a revocation.
import type { AuthorizedSenderKeyring } from '@adea-ai/runtime-gateway-protocol/device-relay'

import { verifiedRelayKeyring, type KeyringInput } from '../relay-keyring'

export function syncKeyring(
  input: KeyringInput,
  read: typeof verifiedRelayKeyring = verifiedRelayKeyring
): () => Promise<AuthorizedSenderKeyring> {
  let floor = 0
  // The accepted signed revision is immutable: return the same object while the revision and its
  // signature do not change, so callers may keep derived facts keyed by it across rounds.
  let accepted: AuthorizedSenderKeyring | undefined
  return async () => {
    const keyring = await read({ ...input, ...(floor > 0 ? { minimumRevision: floor } : {}) })
    floor = Math.max(floor, keyring.revision)
    if (
      accepted !== undefined &&
      accepted.signature.length > 0 &&
      accepted.signature === keyring.signature &&
      accepted.revision === keyring.revision &&
      accepted.workspaceId === keyring.workspaceId
    )
      return accepted
    accepted = keyring
    return keyring
  }
}
