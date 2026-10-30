import type { RuntimeNodeView } from '@adea-ai/db'

export type RelayPrimaryDevice = Readonly<{
  primaryDeviceId: string
  primarySigningPublicKey: string
}>

/**
 * The workspace's primary device: the first paired machine (`local_device`) that is still paired
 * and holds a current signing key. It signs the workspace's sender keyring, and every machine pins
 * its key the first time it pairs, so a later answer from this server cannot swap it. Null until a
 * machine is paired.
 */
export function relayPrimaryDevice(nodes: readonly RuntimeNodeView[]): RelayPrimaryDevice | null {
  const ordered = nodes.toSorted((left, right) => left.pairedAt.localeCompare(right.pairedAt))
  for (const node of ordered) {
    if (node.kind !== 'local_device' || node.pairingState !== 'paired') continue
    const signing = node.keys.find((key) => key.role === 'signing' && key.retiredAt === null)
    if (!node.controlPlaneRuntimeNodeRefId || !signing) continue
    return Object.freeze({
      primaryDeviceId: node.controlPlaneRuntimeNodeRefId,
      primarySigningPublicKey: signing.publicKey,
    })
  }
  return null
}
