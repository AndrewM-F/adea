// The renderer's side of the desktop's own conversations. The shell keeps the personal
// workspace's channels, messages and lead turns on this machine and runs each turn on its own Pi
// host, so the Agent view works with no Adea account; this is the port the API client asks first.
// Nothing here holds a key or a conversation: every call crosses the authenticated bridge.
import type { LocalAgentPort, SignedInExternalAgentPort } from '@adea-ai/api-client/local-agent'
import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'

import { invoke } from './desktop-bridge'

/** The port to this machine's conversations. */
export function createDesktopLocalAgentPort(): LocalAgentPort {
  return {
    request: (request) =>
      invoke('local_agent_request', { ...request }) as ReturnType<LocalAgentPort['request']>,
    content: (op, args) => invoke('local_agent_content', { op, args }),
    call: (area, method, args) => invoke('local_agent_invoke', { area, method, args }),
  }
}

/** This machine's links to agents that live with a provider, in a signed-in workspace. */
export function createDesktopSignedInExternalAgents(): SignedInExternalAgentPort {
  return {
    call: (method, args) =>
      invoke('external_agent_invoke', { method, args: [...args] }) as ReturnType<
        SignedInExternalAgentPort['call']
      >,
  }
}

/**
 * This computer's own model connections, read from its Pi host over the same bridge, for any
 * workspace (signed in or not). Every call names its workspace first, as the client's own do.
 */
export function createDesktopThisMachineModels(): AgentHqModelConnectionsClient {
  return new Proxy(
    {},
    {
      get: (_target, method) =>
        // Never thenable, so awaiting the client itself does not call the bridge.
        typeof method === 'string' && method !== 'then'
          ? (...args: unknown[]) => invoke('local_agent_invoke', { area: 'models', method, args })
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
