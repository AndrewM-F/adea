/*
 * Design tools' pure state changes: turning a design tool's MCP server on or off for agents and
 * adding or removing one. Every change returns a new state for `dev.design.save`.
 */
import {
  DESIGN_MAX_CONNECTIONS,
  designProviderCatalog,
  designProviders,
  designServerName,
  isDesignMcpUrl,
  type DesignConnection,
  type DesignProvider,
  type DesignState,
} from '@adea-ai/types/dev-runtime'

/** The providers with an official MCP server, offered as switches before anything is saved. */
export const officialServerProviders: readonly DesignProvider[] = designProviders.filter(
  (provider) => designProviderCatalog[provider].mcpUrl !== undefined
)

export function providerName(provider: DesignProvider): string {
  return designProviderCatalog[provider].name
}

/** The official server's saved connection, or the catalog default while none is saved. */
export function officialConnection(state: DesignState, provider: DesignProvider): DesignConnection {
  return (
    state.connections.find(
      (connection) => connection.provider === provider && connection.name === provider
    ) ?? {
      provider,
      name: provider,
      mcpUrl: designProviderCatalog[provider].mcpUrl ?? '',
      agents: false,
    }
  )
}

/** The servers a person added by hand, one they named after an official server included. */
export function customConnections(state: DesignState): readonly DesignConnection[] {
  return state.connections.filter(
    ({ provider, name }) => name !== provider || !officialServerProviders.includes(provider)
  )
}

const NAME_TAKEN = 'That name is taken.'

export function setConnectionAgents(
  state: DesignState,
  connection: DesignConnection,
  agents: boolean
): DesignState {
  const known = state.connections.find((item) => item.name === connection.name)
  // A server added by hand holds the official one's name: switching one must not switch the other.
  if (known && known.provider !== connection.provider) throw new Error(NAME_TAKEN)
  return {
    ...state,
    connections: known
      ? state.connections.map((item) =>
          item.name === connection.name ? { ...item, agents } : item
        )
      : [...state.connections, { ...connection, agents }],
  }
}

export type AddServerResult =
  | Readonly<{ ok: true; state: DesignState }>
  | Readonly<{ ok: false; error: string }>

export function addServer(
  state: DesignState,
  input: Readonly<{ name: string; url: string }>
): AddServerResult {
  const url = input.url.trim()
  if (!isDesignMcpUrl(url)) return { ok: false, error: 'Use https, or http on this machine.' }
  const name = designServerName(input.name || new URL(url).hostname)
  if (state.connections.some((connection) => connection.name === name))
    return { ok: false, error: NAME_TAKEN }
  if (state.connections.length >= DESIGN_MAX_CONNECTIONS)
    return { ok: false, error: `Up to ${DESIGN_MAX_CONNECTIONS} servers.` }
  return {
    ok: true,
    state: {
      ...state,
      connections: [...state.connections, { provider: 'other', name, mcpUrl: url, agents: true }],
    },
  }
}

export function removeServer(state: DesignState, name: string): DesignState {
  return {
    ...state,
    connections: state.connections.filter((connection) => connection.name !== name),
  }
}
