// What Octy's Connections page reads and changes (adea#430): a workspace's plugins, and the agents
// that live with another provider. Provider keys are not here: they live on a machine and are read
// and changed there, over the workspace's relay.
import { ApiClientError } from '@adea-ai/api-client'
import type {
  ExternalAgentConnectionState,
  ExternalAgentProvider,
} from '@adea-ai/api-client/external-agents'
import type { WorkspacePlugin } from '@adea-ai/workspace-ui/platform'
import { isListedPlugin } from '@adea-ai/workspace-ui/plugins'

import { remoteClient } from './remote-client'
import { RemoteSignedOutError } from './remote-machines'

export type RemoteWorkspace = Readonly<{ id: string; name: string; canManage: boolean }>

export type LinkedAgent = Readonly<{
  id: string
  provider: ExternalAgentProvider
  state: ExternalAgentConnectionState
  label: string
  createdAt: string
}>

export const LINKED_AGENT_PROVIDER: Readonly<Record<ExternalAgentProvider, string>> = {
  grok_bot: 'Grok Bot',
  openai_dot: 'OpenAI dot',
}

const LINKED_AGENTS = '/v1/account/external-agents'

async function signedIn<T>(read: Promise<T>): Promise<T> {
  try {
    return await read
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

/** The account's workspaces, its own first. */
export async function loadRemoteWorkspaces(): Promise<readonly RemoteWorkspace[]> {
  const workspaces = await signedIn(remoteClient().listWorkspaces())
  return workspaces
    .filter((workspace) => !workspace.deletionPending)
    .toSorted(
      (left, right) =>
        Number(right.isPersonal === true) - Number(left.isPersonal === true) ||
        left.name.localeCompare(right.name)
    )
    .map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      canManage: Boolean(workspace.isPersonal || workspace.canDelete),
    }))
}

/** The provider agents linked to the account. A link that was ended is not one. */
export async function loadLinkedAgents(): Promise<readonly LinkedAgent[]> {
  const { connections } = await signedIn(
    remoteClient().relayJson<{ connections: readonly LinkedAgent[] }>(LINKED_AGENTS, {})
  )
  return connections.filter((connection) => connection.state !== 'revoked')
}

/** Ends a link: the provider's agent can no longer answer in any chat. */
export async function unlinkAgent(connectionId: string): Promise<void> {
  await signedIn(
    remoteClient().relayJson(`${LINKED_AGENTS}/${encodeURIComponent(connectionId)}`, {
      method: 'DELETE',
    })
  )
}

export const PLUGIN_VIEWS = [
  { value: 'all', label: 'All' },
  { value: 'added', label: 'Added' },
  { value: 'mcp', label: 'MCP servers' },
  { value: 'services', label: 'Services' },
] as const

export type PluginView = (typeof PLUGIN_VIEWS)[number]['value']

export const pluginView = (value: unknown): PluginView =>
  PLUGIN_VIEWS.find((view) => view.value === value)?.value ?? 'all'

/** The plugins one view shows, added ones first, each group in the catalog's order. */
export function pluginsIn(
  plugins: readonly WorkspacePlugin[],
  view: PluginView,
  query: string
): readonly WorkspacePlugin[] {
  const needle = query.trim().toLocaleLowerCase()
  return plugins
    .filter(
      (plugin) =>
        isListedPlugin(plugin) &&
        (view === 'all' ||
          (view === 'added' && isAdded(plugin)) ||
          (view === 'mcp' && plugin.surfaces.includes('mcp')) ||
          (view === 'services' && plugin.kind === 'connector')) &&
        (!needle ||
          `${plugin.name} ${plugin.publisher} ${plugin.description}`
            .toLocaleLowerCase()
            .includes(needle))
    )
    .toSorted((left, right) => Number(isAdded(right)) - Number(isAdded(left)))
}

/** Added to the workspace, or asked for and waiting on its approval. */
export const isAdded = (plugin: Pick<WorkspacePlugin, 'installed' | 'installationStatus'>) =>
  plugin.installed || plugin.installationStatus === 'pending-authorization'
