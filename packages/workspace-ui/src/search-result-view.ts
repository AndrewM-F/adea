// Where a search result opens. The palette opens over whichever view is on show (Dev, Home,
// Usage), so picking a result switches to Agent view only for what lives there.
import type { WorkspaceSearchResult } from '@adea-ai/types'
import type { AppCommandResult } from './app-commands'
import type { SessionCommandResult } from './roam/commands/session-commands'
import type { RoamSearchResult } from './roam/search/roam-search'

/**
 * Whether picking `result` shows Agent view: a conversation, message, Agent, Artifact or Task
 * does. Settings, an app's command and Mark all read act where the person is; a project opens in Dev when the host
 * takes it (the shell decides that one after asking the host).
 */
export function searchResultOpensAgentView(
  result: Pick<
    WorkspaceSearchResult | RoamSearchResult | SessionCommandResult | AppCommandResult,
    'kind'
  >
): boolean {
  return (
    result.kind === 'channel' ||
    result.kind === 'message' ||
    result.kind === 'agent' ||
    result.kind === 'artifact' ||
    result.kind === 'task' ||
    result.kind === 'roam-session' ||
    result.kind === 'roam-message' ||
    result.kind === 'session-command'
  )
}
