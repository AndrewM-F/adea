import { ApiClientError } from '@adea-ai/api-client'
import {
  parsePiDeviceRelayPresence,
  type PiDeviceRelayPresence,
} from '@adea-ai/types/pi-device-relay'

import { remoteClient } from './remote-client'

/**
 * The account's machines as the remote access pages show them: every runtime node paired into a
 * workspace the account belongs to, with whether it holds its relay socket now.
 *
 * Presence is display only. Choosing a machine to run a turn needs the keyring the session trusts
 * (see `@adea-ai/api-client/relay-machines`), which a later phase brings to the browser.
 */
export type RemoteMachineState = 'online' | 'offline' | 'unpaired' | 'revoked'

export type RemoteMachine = Readonly<{
  id: string
  name: string
  platform: string
  softwareVersion: string
  state: RemoteMachineState
  /** When the relay last saw it connect or disconnect, else when the node last proved itself. */
  lastSeenAt: string | null
  workspaceId: string
  workspaceName: string
}>

type NodeInput = Readonly<{
  id: string
  controlPlaneRuntimeNodeRefId: string | null
  displayName: string
  pairingState: string
  platform: string
  softwareVersion: string
  lastSeenAt: string | null
}>

type WorkspaceInput = Readonly<{ id: string; name: string }>

const STATE_ORDER: Record<RemoteMachineState, number> = {
  online: 0,
  offline: 1,
  unpaired: 2,
  revoked: 3,
}

/** Joins each workspace's nodes with the relay's presence. Online first, then by name. */
export function remoteMachines(
  workspaces: readonly Readonly<{
    workspace: WorkspaceInput
    nodes: readonly NodeInput[]
    presence: readonly PiDeviceRelayPresence[]
  }>[]
): RemoteMachine[] {
  const machines: RemoteMachine[] = []
  const seen = new Set<string>()
  for (const { workspace, nodes, presence } of workspaces) {
    for (const node of nodes) {
      if (seen.has(node.id)) continue
      seen.add(node.id)
      const relay = node.controlPlaneRuntimeNodeRefId
        ? presence.find((entry) => entry.deviceId === node.controlPlaneRuntimeNodeRefId)
        : undefined
      const state: RemoteMachineState =
        node.pairingState === 'revoked'
          ? 'revoked'
          : node.pairingState !== 'paired'
            ? 'unpaired'
            : relay?.online
              ? 'online'
              : 'offline'
      machines.push({
        id: node.id,
        name: node.displayName,
        platform: node.platform,
        softwareVersion: node.softwareVersion,
        state,
        lastSeenAt: relay?.lastSeenAt ?? node.lastSeenAt,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
      })
    }
  }
  return machines.toSorted(
    (left, right) =>
      STATE_ORDER[left.state] - STATE_ORDER[right.state] || left.name.localeCompare(right.name)
  )
}

/** A short "5 min ago" for a timestamp, or null when there is none to show. */
export function seenAgo(value: string | null, now = Date.now()): string | null {
  if (!value) return null
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return null
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return 'just now'
  const format = new Intl.RelativeTimeFormat('en', { numeric: 'always', style: 'short' })
  if (seconds < 3600) return format.format(-Math.floor(seconds / 60), 'minute')
  if (seconds < 86_400) return format.format(-Math.floor(seconds / 3600), 'hour')
  return format.format(-Math.floor(seconds / 86_400), 'day')
}

/**
 * Renames a machine in its workspace. Only the label changes: the machine keeps its keys and its
 * pairing.
 */
export async function renameRemoteMachine(machine: RemoteMachine, name: string): Promise<void> {
  await remoteClient().renameRuntimeNode(machine.workspaceId, machine.id, name)
}

/**
 * Revokes a machine from its workspace. Adea refuses commands to it at once and closes its relay
 * socket, so nothing reaches it through Octy any more. Its own files and Pi agent stay on it.
 */
export async function revokeRemoteMachine(machine: RemoteMachine): Promise<void> {
  await remoteClient().revokeRuntimeNode(
    machine.workspaceId,
    machine.id,
    'Revoked from Octy > Machines'
  )
}

/** Thrown when the session ended while the page was open: the page offers sign-in again. */
export class RemoteSignedOutError extends Error {}

/** Whether a read failed because the session ended. */
export const isSignedOut = (error: unknown): boolean =>
  error instanceof RemoteSignedOutError || (error instanceof ApiClientError && error.status === 401)

async function readPresence(workspaceId: string): Promise<PiDeviceRelayPresence[]> {
  try {
    const response = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/relay/presence`,
      { credentials: 'same-origin', headers: { accept: 'application/json' } }
    )
    if (!response.ok) return []
    return parsePiDeviceRelayPresence(await response.json()) ?? []
  } catch {
    // The relay being unreachable reads as every machine offline, never as a page error.
    return []
  }
}

/** Loads every machine across the account's workspaces. */
export async function loadRemoteMachines(): Promise<RemoteMachine[]> {
  const client = remoteClient()
  try {
    const workspaces = await client.listWorkspaces()
    const listed = await Promise.all(
      workspaces
        .filter((workspace) => !workspace.deletionPending)
        .map(async (workspace) => {
          const [{ nodes }, presence] = await Promise.all([
            client.listRuntimeNodes(workspace.id),
            readPresence(workspace.id),
          ])
          return { workspace, nodes, presence }
        })
    )
    return remoteMachines(listed)
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}
