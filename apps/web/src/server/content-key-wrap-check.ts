import { canonicalJsonStringify } from '@adea-ai/contracts/canonical-json'
import {
  contentKeyRecipients,
  ContentKeyWrapSchema,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  AuthorizedSenderKeyringSchema,
  keyringGenesis,
  keyringManagers,
  verifyRelayBytes,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import type { PiRelayContentKeyWrap } from '@adea-ai/types/pi-device-relay'

/**
 * The relay's check of content-key wraps against the keyring it stores (content-key recovery design,
 * step S2). Public keys only: it proves who signed a wrap and for whom, and can open none. The
 * recipient still checks its own wraps, so this only keeps a sign-in without a manager key from
 * replacing wraps or taking version numbers.
 */

/** What a manager signs, as `wrapContentKey` in the protocol package writes it. */
const WRAP_SIGNATURE_CONTEXT = 'adea-content-key-wrap-signature-v1'

/** The stored keyring, or undefined when there is none it can check a wrap against. */
export function wrapCheckKeyring(stored: string | undefined): AuthorizedSenderKeyring | undefined {
  if (stored === undefined) return undefined
  try {
    const parsed = AuthorizedSenderKeyringSchema.safeParse(JSON.parse(stored))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

async function signedBy(wrap: unknown, workspaceId: string, signers: ReadonlyMap<string, string>) {
  const parsed = ContentKeyWrapSchema.safeParse(wrap)
  if (!parsed.success || parsed.data.workspaceId !== workspaceId) return undefined
  const { signature, ...body } = parsed.data
  const publicKey = signers.get(body.primarySigningKeyId)
  if (publicKey === undefined) return undefined
  const input = new TextEncoder().encode(
    `${WRAP_SIGNATURE_CONTEXT}\n${canonicalJsonStringify(body)}`
  )
  return (await verifyRelayBytes(publicKey, signature, input)) ? body : undefined
}

/**
 * Whether every wrap may be stored: signed by a device that manages the keyring now, for a live key
 * the keyring lists, sealed to that key's current encryption key. One bad wrap refuses them all, at
 * the first one, so a forged request costs little.
 */
export async function publishableWraps(
  wraps: readonly PiRelayContentKeyWrap[],
  keyring: AuthorizedSenderKeyring
): Promise<boolean> {
  const managers = new Map(
    keyringManagers(keyring).map((manager) => [manager.signingKeyId, manager.signingPublicKey])
  )
  const recipients = new Map(
    contentKeyRecipients(keyring).map((entry) => [entry.senderKeyId, entry.encryptionKeyId])
  )
  for (const { wrap, recipientKeyId } of wraps) {
    const encryptionKeyId = recipients.get(recipientKeyId)
    if (encryptionKeyId === undefined || wrap.recipientEncryptionKeyId !== encryptionKeyId)
      return false
    const body = await signedBy(wrap, keyring.workspaceId, managers)
    if (!body || (body.createdInRevision ?? 1) > body.keyringRevision) return false
  }
  return true
}

/**
 * The newest version a manager really made, among wraps stored before the relay checked them; 0 when
 * none is. A wrap by a device that managed the keyring once still counts, revoked or not: its number
 * was used, and a second key under it would make what the first one sealed unreadable.
 */
export async function newestSignedVersion(
  stored: Iterable<Readonly<Record<string, unknown>>>,
  keyring: AuthorizedSenderKeyring
): Promise<number> {
  const signers = onceManagers(keyring)
  const newestFirst = [...stored].toSorted((left, right) => Number(right.ckv) - Number(left.ckv))
  for (const wrap of newestFirst)
    if (await signedBy(wrap, keyring.workspaceId, signers)) return Number(wrap.ckv)
  return 0
}

/** Every device the keyring can show managed it at some time, with its signing key. */
function onceManagers(keyring: AuthorizedSenderKeyring): Map<string, string> {
  const managers = keyringManagers(keyring)
  const chain = keyring.keyringVersion === 2 ? keyring.managerChain : []
  const signers = new Map(
    [...managers, ...chain.flatMap((certificate) => certificate.managers)].map((manager) => [
      manager.signingKeyId,
      manager.signingPublicKey,
    ])
  )
  // A long chain drops its oldest certificates, and with them who managed then. Any device of such a
  // keyring may have been one, so its wraps count: a number is never handed out twice.
  const shortened = (chain[0]?.index ?? 0) > 0
  const genesis = keyringGenesis(keyring).signingKeyId
  for (const entry of keyring.entries)
    if (entry.kind === 'device' && (shortened || entry.senderKeyId === genesis))
      signers.set(entry.senderKeyId, entry.signingPublicKey)
  return signers
}
