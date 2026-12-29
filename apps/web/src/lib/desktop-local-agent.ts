// The renderer's side of the desktop's own conversations. The shell keeps the personal
// workspace's channels, messages and lead turns on this machine and runs each turn on its own Pi
// host, so the Agent view works with no Adea account; this is the port the API client asks first.
// Nothing here holds a key or a conversation: every call crosses the authenticated bridge.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { LocalAgentPort, SignedInExternalAgentPort } from '@adea-ai/api-client/local-agent'
import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'

import { invoke, listen } from './desktop-bridge'

/**
 * A model call to this machine. The bridge passes only an error's message on, which is the
 * machine's reason code for a refusal, so it goes back on `code`, where the readers of
 * `ModelMetadataUnavailable` look.
 */
function callModels(method: string, args: readonly unknown[]): Promise<unknown> {
  return invoke('local_agent_invoke', { area: 'models', method, args }).catch((error: unknown) => {
    if (error instanceof Error && /^[A-Z][A-Z_]+$/.test(error.message))
      Object.assign(error, { code: error.message })
    throw error
  })
}

/** The port to this machine's conversations. */
export function createDesktopLocalAgentPort(): LocalAgentPort {
  return {
    request: (request) =>
      invoke('local_agent_request', { ...request }) as ReturnType<LocalAgentPort['request']>,
    content: (op, args) => invoke('local_agent_content', { op, args }),
    call: (area, method, args) =>
      area === 'models'
        ? callModels(method, args)
        : invoke('local_agent_invoke', { area, method, args }),
    onConversationChanged(listener) {
      let stopped = false
      let dispose: (() => void) | undefined
      void listen<{ channelId: string }>('local-conversation-changed', ({ payload }) => {
        if (!stopped) listener(payload.channelId)
      }).then(
        (stop) => (stopped ? stop() : (dispose = stop)),
        // A shell without the event: its conversations refresh when they are read.
        () => undefined
      )
      return () => {
        stopped = true
        dispose?.()
      }
    },
  }
}

/** This machine's links to agents that live with a provider, in a signed-in workspace. */
function createDesktopSignedInExternalAgents(): SignedInExternalAgentPort {
  return {
    call: (method, args) =>
      invoke('external_agent_invoke', { method, args: [...args] }) as ReturnType<
        SignedInExternalAgentPort['call']
      >,
    onRepliesWaiting(listener) {
      let stopped = false
      let dispose: (() => void) | undefined
      void listen<{ workspaceId: string }>('external-agent-replies-waiting', ({ payload }) => {
        if (!stopped && typeof payload?.workspaceId === 'string') listener(payload.workspaceId)
      }).then(
        (stop) => (stopped ? stop() : (dispose = stop)),
        // A shell without the event: the carrier's fallback poll collects held replies.
        () => undefined
      )
      return () => {
        stopped = true
        dispose?.()
      }
    },
  }
}

/**
 * This computer's own model connections, read from its Pi Roam over the same bridge, for any
 * workspace (signed in or not). Every call names its workspace first, as the client's own do.
 */
export function createDesktopThisMachineModels(): AgentHqModelConnectionsClient {
  return new Proxy(
    {},
    {
      get: (_target, method) =>
        // Never thenable, so awaiting the client itself does not call the bridge.
        typeof method === 'string' && method !== 'then'
          ? (...args: unknown[]) => callModels(method, args)
          : undefined,
    }
  ) as AgentHqModelConnectionsClient
}

/**
 * Whether this machine serves a workspace's routes (its conversations and its task board). Signed
 * out, it always does. Signed in, it does for the Home that lives only on this machine (the cloud
 * was unreachable and the desktop works on its own): Adea has no such workspace, so a write sent
 * there could only be refused.
 */
export function localAgentServesWorkspace(
  state: Readonly<{ signedIn: boolean; deviceLocal: boolean }>
): boolean {
  return !state.signedIn || state.deviceLocal
}

type DesktopRoute = Readonly<{ workspaceId: string; here: boolean }>
/** The last route each client was given. */
const routed = new WeakMap<object, DesktopRoute>()

/**
 * Points the client at what this machine serves for the workspace. Returns what undoes it, which
 * a computation that runs again calls only after its next run: what that run has set stays.
 */
export function routeDesktopWorkspace(
  client: Pick<
    AgentHqApiClient,
    'useLocalAgent' | 'useSignedInExternalAgents' | 'useSignedInMessaging' | 'useSignedInRoam'
  >,
  state: Readonly<{ workspaceId: string; signedIn: boolean; deviceLocal: boolean }>
): () => void {
  const { workspaceId } = state
  const here = localAgentServesWorkspace(state)
  const route: DesktopRoute = { workspaceId, here }
  routed.set(client, route)
  if (here) client.useLocalAgent(workspaceId, createDesktopLocalAgentPort())
  else {
    client.useLocalAgent(workspaceId, null)
    // Agents that live with a provider are still linked from this machine: it carries the link,
    // and the workspace's chat with the agent is Adea's.
    client.useSignedInExternalAgents(createDesktopSignedInExternalAgents())
    // So are the bots that reach the workspace's agents from a chat app (adea#493).
    client.useSignedInMessaging(createDesktopLocalAgentPort())
    // The person's own Pi Roam may run here all the same: the shell says for which workspace.
    client.useSignedInRoam(createDesktopLocalAgentPort())
  }
  return () => {
    const last = routed.get(client)
    const replaced = last !== undefined && last !== route && last.here === here
    if (here) {
      if (!replaced || last.workspaceId !== workspaceId) client.useLocalAgent(workspaceId, null)
    } else if (!replaced) {
      client.useSignedInExternalAgents(null)
      client.useSignedInMessaging(null)
      client.useSignedInRoam(null)
    }
  }
}
