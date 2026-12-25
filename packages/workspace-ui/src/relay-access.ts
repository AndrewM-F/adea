import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RelaySessionApprovalState } from '@adea-ai/api-client/relay-session'
import { createEffect, createSignal, type Accessor } from 'solid-js'

import type { MachineRelaySession } from './machine-relay'
import { visibleInterval } from './visible-interval'

export type RelayAccessState = RelaySessionApprovalState['state']

/**
 * Reads this browser's access to a workspace's history. A workspace whose main machine has not
 * published a keyring seals nothing yet, so there is nothing to wait for: that reads as null.
 */
export function relaySessionAccess(
  client: Pick<AgentHqApiClient, 'relayJson'>,
  workspaceId: string,
  // The relay modules load on first use, so the startup bundle stays clear of them.
  session: () => Promise<Pick<MachineRelaySession, 'approval'>> = async () =>
    (await import('./machine-relay')).machineRelaySession(client as AgentHqApiClient, workspaceId)
): () => Promise<RelayAccessState | null> {
  let opened: Promise<Pick<MachineRelaySession, 'approval'>> | undefined
  return async () => {
    opened ??= session()
    const { state } = await (await opened).approval()
    if (state !== 'pending') return state
    const { keyring } = await client.relayJson<{ keyring: unknown }>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/relay/keyring`,
      { method: 'GET' }
    )
    return keyring == null ? null : state
  }
}

/** How often a browser that is not approved yet checks again. */
const POLL_MS = 5_000

/**
 * Whether this browser may open the workspace's history: the workspace key reaches a session only
 * once the owner's main machine approves it. Re-reads while it is not approved and the page is
 * attended (a forgotten tab must not poll the hosted database all day), and stops once it is, once
 * the workspace turns out to seal nothing, or once the first read fails (the relay is out of reach,
 * and the conversation says so where it matters). A browser already shown as waiting keeps asking
 * after a failed read: the approval may come while its network is away.
 */
export function useRelayAccess(
  read: Accessor<(() => Promise<RelayAccessState | null>) | undefined>
): Accessor<RelayAccessState | undefined> {
  const [state, setState] = createSignal<RelayAccessState>()
  createEffect(read, (current) => {
    setState(undefined)
    if (!current) return
    let active = true
    let reading = false
    let waiting = false
    const check = async () => {
      if (!active || reading) return
      reading = true
      try {
        const next = await current()
        if (!active) return
        waiting = next !== null
        setState(next ?? undefined)
        if (next === null || next === 'approved') stop()
      } catch {
        if (!waiting) stop()
      } finally {
        reading = false
      }
    }
    const stopPolling = visibleInterval(() => void check(), POLL_MS)
    const stop = () => {
      active = false
      stopPolling()
    }
    void check()
    return stop
  })
  return state
}
