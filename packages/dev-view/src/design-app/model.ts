/*
 * The Design app's pure state changes: adding and removing canvases, and turning a design tool's
 * MCP server on or off for agents. Every change returns a new state for `dev.design.save`.
 */
import {
  DESIGN_MAX_CANVASES,
  DESIGN_MAX_CONNECTIONS,
  designProviderCatalog,
  designProviderForUrl,
  designProviders,
  designServerName,
  isDesignCanvasUrl,
  isDesignMcpUrl,
  type DesignCanvas,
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

/** A canvas's default name: the last readable part of its link, else the provider's name. */
export function defaultCanvasName(url: string): string {
  const provider = designProviderForUrl(url)
  try {
    const parsed = new URL(url)
    const segments = parsed.pathname.split('/').filter(Boolean)
    const last = segments.at(-1)
    if (last && !/^[A-Za-z0-9]{12,}$/.test(last)) {
      const readable = decodeURIComponent(last).replace(/[-_]+/g, ' ').trim()
      if (readable) return readable.slice(0, 128)
    }
    return provider === 'other' ? parsed.hostname.slice(0, 128) : providerName(provider)
  } catch {
    return providerName(provider)
  }
}

/**
 * Whether a canvas opens in the system browser instead of the built-in one. claude.ai sits behind
 * Cloudflare's human check, which never passes in the built-in browser's automated headless
 * Chrome: the checkbox only reloads the page. Adea does not try to get around that check.
 */
export function opensInBrowser(canvas: Pick<DesignCanvas, 'provider'>): boolean {
  return canvas.provider === 'claude-design'
}

export function mintCanvasId(random: () => number = Math.random): string {
  return `c${Date.now().toString(36)}${Math.floor(random() * 0x100000).toString(36)}`.slice(0, 64)
}

export type AddCanvasResult =
  | Readonly<{ ok: true; state: DesignState; canvas: DesignCanvas }>
  | Readonly<{ ok: false; error: string }>

export function addCanvas(
  state: DesignState,
  input: Readonly<{ url: string; name?: string; id: string }>
): AddCanvasResult {
  const url = input.url.trim()
  if (!isDesignCanvasUrl(url)) return { ok: false, error: 'Use an https link.' }
  const existing = state.canvases.find((canvas) => canvas.url === url)
  if (existing) return { ok: true, state, canvas: existing }
  if (state.canvases.length >= DESIGN_MAX_CANVASES)
    return { ok: false, error: `Up to ${DESIGN_MAX_CANVASES} canvases.` }
  const canvas: DesignCanvas = {
    id: input.id,
    provider: designProviderForUrl(url),
    name: (input.name?.trim() || defaultCanvasName(url)).slice(0, 128),
    url,
  }
  return { ok: true, state: { ...state, canvases: [...state.canvases, canvas] }, canvas }
}

export function removeCanvas(state: DesignState, id: string): DesignState {
  return { ...state, canvases: state.canvases.filter((canvas) => canvas.id !== id) }
}

/** Canvases grouped by provider, in the catalog's order, without empty groups. */
export function canvasGroups(
  state: DesignState
): readonly Readonly<{ provider: DesignProvider; canvases: readonly DesignCanvas[] }>[] {
  return designProviders
    .map((provider) => ({
      provider,
      canvases: state.canvases.filter((canvas) => canvas.provider === provider),
    }))
    .filter((group) => group.canvases.length > 0)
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

/** The servers a person added by hand. */
export function customConnections(state: DesignState): readonly DesignConnection[] {
  return state.connections.filter(
    (connection) => !officialServerProviders.some((provider) => connection.name === provider)
  )
}

export function setConnectionAgents(
  state: DesignState,
  connection: DesignConnection,
  agents: boolean
): DesignState {
  const known = state.connections.some((item) => item.name === connection.name)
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
    return { ok: false, error: 'That name is taken.' }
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
