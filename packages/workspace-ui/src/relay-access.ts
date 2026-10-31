import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RelaySessionApprovalState } from '@adea-ai/api-client/relay-session'
import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'

import type { MachineRelaySession } from './machine-relay'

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
 * once the owner's main machine approves it. Re-reads while it is not approved, and stops once it
 * is, once the workspace turns out to seal nothing, or once a read fails (the relay is out of
 * reach, and the conversation says so where it matters).
 */
export function useRelayAccess(
  read: Accessor<(() => Promise<RelayAccessState | null>) | undefined>
): Accessor<RelayAccessState | undefined> {
  const [state, setState] = createSignal<RelayAccessState>()
  createEffect(() => {
    const current = read()
    setState(undefined)
    if (!current) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = async () => {
      try {
        const next = await current()
        if (!active) return
        setState(next ?? undefined)
        if (next === null || next === 'approved') return
      } catch {
        return
      }
      timer = setTimeout(() => void check(), POLL_MS)
    }
    void check()
    onCleanup(() => {
      active = false
      clearTimeout(timer)
    })
  })
  return state
}
