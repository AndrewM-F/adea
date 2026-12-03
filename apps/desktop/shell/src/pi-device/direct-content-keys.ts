// The workspace content keys of a machine with no account, for the sessions it paired directly
// (`adea serve --listen`). A paired app seals prompts and answers under the content key, as a
// browser does for a signed-in machine; with no Adea to publish wraps through, the listener hands
// each session its own wraps when it asks (direct-listener.ts). A wrap is ciphertext sealed to that
// session's encryption key and signed by this machine's own device key, so anyone may fetch one and
// only the session it names can open it.
//
// Versions follow relay-content-keys.ts: a revocation, and every 30 days, starts a new version the
// revoked key never receives, and a lost state after a revocation refuses rather than restarting.
import {
  contentKeyRecipients,
  wrapContentKey,
  type ContentKeyWrap,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  relaySigningKeyPairFromSeed,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { PiDeviceIdentity } from './identity'
import {
  advanceContentKeyState,
  keptContentKeyVersions,
  derivedContentKey,
  saveContentKeyState,
} from './relay-content-keys'

/** The content key state beside the direct keyring; versions and key ids, no secret. */
export function directContentKeyStatePath(keyringPath: string): string {
  return `${keyringPath}.content-keys.json`
}

/**
 * The wraps of every kept content key version for one paired session, or `undefined` when the
 * keyring does not list that key as approved (unknown or revoked) or the version state is lost
 * after a revocation. Rotates first when the keyring revoked a key since the last version.
 */
export async function directContentKeyWraps(
  input: Readonly<{
    identity: Pick<PiDeviceIdentity, 'contentKeySeed' | 'relaySecrets'>
    keyring: AuthorizedSenderKeyring
    statePath: string
    recipientKeyId: string
    now?: () => Date
  }>
): Promise<readonly ContentKeyWrap[] | undefined> {
  const recipient = contentKeyRecipients(input.keyring).find(
    (entry) => entry.senderKeyId === input.recipientKeyId && entry.kind === 'session'
  )
  if (!recipient) return undefined
  const now = input.now?.() ?? new Date()
  const advanced = advanceContentKeyState(input.statePath, input.keyring, now)
  if (advanced === 'refused') return undefined
  if (advanced.rotate) saveContentKeyState(input.statePath, advanced.state)
  const signer = await relaySigningKeyPairFromSeed(
    'device',
    input.identity.relaySecrets.signingSeed
  )
  const wraps: ContentKeyWrap[] = []
  for (const ckv of keptContentKeyVersions(advanced.state.ckv))
    wraps.push(
      await wrapContentKey({
        contentKey: derivedContentKey(input.identity, input.keyring.workspaceId, ckv),
        keyring: input.keyring,
        recipientKeyId: recipient.senderKeyId,
        signer,
        now,
      })
    )
  return wraps
}
