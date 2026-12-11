import type { ApiRuntimeConnection, ApiRuntimeNodeConnectionsResponse } from '@adea-ai/api-client'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'

const FRESHNESS_WINDOW_MS = 5 * 60 * 1000
export type NodeProof = Pick<
  ApiRuntimeNodeConnectionsResponse['node'],
  'health' | 'pairingState' | 'lastProofAt'
>

/** Registration and signed relay approval are separate observations. */
export function runtimeNodeApproval(
  node: Pick<
    ApiRuntimeNodeConnectionsResponse['node'],
    'pairingState' | 'controlPlaneRuntimeNodeRefId'
  >,
  machine: RelayMachine | undefined,
  denied = false
): Readonly<{ label: string; variant: 'outline' | 'secondary' | 'destructive' }> {
  if (node.pairingState === 'revoked') return { label: 'Revoked', variant: 'destructive' }
  const state = machine?.deviceId === node.controlPlaneRuntimeNodeRefId ? machine?.state : undefined
  if (denied && (state === undefined || state === 'not_approved'))
    return { label: 'Denied', variant: 'destructive' }
  switch (state) {
    case undefined:
      return { label: 'Paired · approval status unavailable', variant: 'outline' }
    case 'online':
      return { label: 'Approved and online', variant: 'secondary' }
    case 'offline':
      return { label: 'Approved · offline', variant: 'secondary' }
    case 'not_approved':
      return { label: 'Paired, waiting for approval', variant: 'outline' }
    case 'revoked':
      return { label: 'Revoked', variant: 'destructive' }
  }
}

/**
 * A machine's status in one chip, as Your machines shows it: online or offline once approved, or
 * why it cannot run work yet. `off` dims the row and its mark.
 */
export function runtimeNodeStatus(
  node: Pick<
    ApiRuntimeNodeConnectionsResponse['node'],
    'pairingState' | 'controlPlaneRuntimeNodeRefId'
  >,
  machine: RelayMachine | undefined,
  denied = false
): Readonly<{
  label: string
  tone: 'success' | 'neutral' | 'warning' | 'danger' | 'info'
  off: boolean
}> {
  if (node.pairingState === 'revoked') return { label: 'Revoked', tone: 'danger', off: true }
  const state = machine?.deviceId === node.controlPlaneRuntimeNodeRefId ? machine?.state : undefined
  if (denied && (state === undefined || state === 'not_approved'))
    return { label: 'Denied', tone: 'danger', off: true }
  switch (state) {
    case undefined:
      return { label: 'Paired', tone: 'info', off: false }
    case 'online':
      return { label: 'Online', tone: 'success', off: false }
    case 'offline':
      return { label: 'Offline', tone: 'neutral', off: true }
    case 'not_approved':
      return { label: 'Waiting for approval', tone: 'warning', off: false }
    case 'revoked':
      return { label: 'Revoked', tone: 'danger', off: true }
  }
}

/**
 * A machine's role for the workspace's devices: whether it approves new devices and sessions and
 * can revoke them (`Manages devices`), or only runs work (`Member`). Unknown before this browser
 * reads the keyring.
 */
export function runtimeNodeRole(
  machine: RelayMachine | undefined
): Readonly<{ label: string; manager: boolean }> | null {
  if (!machine || machine.state === 'revoked' || machine.state === 'not_approved') return null
  return machine.manager
    ? { label: 'Manages devices', manager: true }
    : { label: 'Member', manager: false }
}

/** What the person reads when a change to a machine's role or access was not made. */
export function deviceChangeNotice(result: string): string | null {
  switch (result) {
    case 'done':
      return null
    case 'last_manager':
      return 'One machine must keep managing devices. Make another machine a manager first.'
    case 'not_manager':
      return 'Only a machine that manages devices can change this. Open ADEA on one of them.'
    case 'not_owner':
      return 'Only your own machines with full access can manage devices.'
    case 'unknown_device':
      return 'That machine is not approved yet.'
    case 'outdated':
      return 'Update ADEA on every machine first: an older version cannot follow a second manager.'
    case 'not_running':
      return 'This machine is not connected to the workspace right now.'
    default:
      return 'That did not work. Try again.'
  }
}

/** Either authoritative registration read can downgrade the inspector. */
export function conservativeNodeProof(first: NodeProof, second: NodeProof, now: number): NodeProof {
  const firstAt = Date.parse(first.lastProofAt ?? '')
  const secondAt = Date.parse(second.lastProofAt ?? '')
  return {
    pairingState:
      first.pairingState === 'revoked' || second.pairingState === 'revoked' ? 'revoked' : 'paired',
    health:
      first.health === 'unknown' || second.health === 'unknown'
        ? 'unknown'
        : first.health === 'stale' || second.health === 'stale'
          ? 'stale'
          : 'healthy',
    lastProofAt:
      !Number.isFinite(firstAt) || !Number.isFinite(secondAt) || firstAt > now || secondAt > now
        ? null
        : firstAt <= secondAt
          ? first.lastProofAt
          : second.lastProofAt,
  }
}

/** Read classifications only; neither a recent proof nor eligibility authorizes execution. */
export function nodeProofState(node: NodeProof, now: number): string {
  const proof = Date.parse(node.lastProofAt ?? '')
  if (!Number.isFinite(proof) || proof > now || node.health === 'unknown') return 'Proof unknown'
  return node.health === 'stale' || now - proof > FRESHNESS_WINDOW_MS
    ? 'Stale proof'
    : 'Recent proof'
}

export function connectionFreshness(
  connection: ApiRuntimeConnection,
  now: number
): ApiRuntimeConnection['freshness']['state'] {
  const observed = Date.parse(connection.freshness.observedAt)
  const outerObserved = Date.parse(connection.observedAt)
  const expires = connection.freshness.expiresAt
    ? Date.parse(connection.freshness.expiresAt)
    : undefined
  if (
    !Number.isFinite(observed) ||
    !Number.isFinite(outerObserved) ||
    observed > now ||
    outerObserved > now ||
    (expires !== undefined && (!Number.isFinite(expires) || expires < observed))
  )
    return 'unknown'
  if (expires !== undefined && now >= expires) return 'expired'
  const state = connection.freshness.state
  return state === 'fresh' &&
    (now - observed > FRESHNESS_WINDOW_MS || now - outerObserved > FRESHNESS_WINDOW_MS)
    ? 'stale'
    : state
}

export function runtimeInspectionState(
  connection: ApiRuntimeConnection,
  node: NodeProof,
  now: number
): string {
  if (node.pairingState === 'revoked') return 'Host revoked'
  if (
    nodeProofState(node, now) !== 'Recent proof' ||
    connectionFreshness(connection, now) !== 'fresh'
  )
    return 'Refresh required'
  return `Reported ${connection.eligibility.state}`
}

export function runtimeInventoryLoadNotice(error: unknown): string {
  const status =
    typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined
  if (status === 401)
    return 'Signed out: sign in again to see other machines. This one works without it.'
  if (status === 403) return 'Owners and admins only.'
  if (status === 503) return 'Host discovery unavailable.'
  return 'Couldn’t load hosts. Refresh.'
}

/** Only contract enum values use this formatter; upstream free-form error text is never rendered. */
export function runtimeStateLabel(value: string): string {
  return value.replaceAll('_', ' ')
}
