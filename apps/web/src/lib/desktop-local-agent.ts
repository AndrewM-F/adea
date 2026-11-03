// The renderer's side of the desktop's own conversations. The shell keeps the personal
// workspace's channels, messages and lead turns on this machine and runs each turn on its own Pi
// host, so the Agent view works with no Adea account; this is the port the API client asks first.
// Nothing here holds a key or a conversation: every call crosses the authenticated bridge.
import type { LocalAgentPort } from '@adea-ai/api-client/local-agent'

import { invoke } from './desktop-bridge'

/** The port to this machine's conversations. */
export function createDesktopLocalAgentPort(): LocalAgentPort {
  return {
    request: (request) =>
      invoke('local_agent_request', { ...request }) as ReturnType<LocalAgentPort['request']>,
    content: (op, args) => invoke('local_agent_content', { op, args }),
    invoke: (area, method, args) => invoke('local_agent_invoke', { area, method, args }),
  }
}
