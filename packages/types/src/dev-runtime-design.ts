// The Design app's wire DTOs (`dev.design.*`): the canvases and design files a person keeps in the
// Design view (Claude Design, Figma, Canva or any other web canvas, each opened in the built-in
// browser) and the design tools whose MCP servers Adea hands to the harnesses it launches, so the
// active agent can read and edit those files. Nothing is fetched here: a canvas is only a link, and
// an MCP server is only an address the harness itself connects to and signs in to.
import { exactKeys, fail, literal, record, stringValue } from './dev-runtime-validation-internal'

function list<T>(
  value: unknown,
  path: string,
  max: number,
  decode: (item: unknown, path: string) => T
): readonly T[] {
  if (!Array.isArray(value)) fail(path, 'expected array')
  if (value.length > max) fail(path, `array exceeds ${max}`)
  return value.map((item, index) => decode(item, `${path}[${index}]`))
}

export const designProviders = ['claude-design', 'figma', 'canva', 'other'] as const
export type DesignProvider = (typeof designProviders)[number]

/** A canvas or design file, opened in the Design view's browser. */
export type DesignCanvas = Readonly<{
  /** Client-minted, stable across edits. */
  id: string
  provider: DesignProvider
  name: string
  /** An https page: the canvas, file or board itself. */
  url: string
}>

/**
 * A design tool's MCP server. With `agents` on, every harness Adea launches gets it next to Adea's
 * own (none by default), and the harness connects and signs in to it itself.
 */
export type DesignConnection = Readonly<{
  provider: DesignProvider
  /** The MCP server's name in the harness (`figma`, `canva`, or a custom one). */
  name: string
  /** Streamable HTTP endpoint: https, or http on this machine (Figma's desktop server). */
  mcpUrl: string
  agents: boolean
}>

export type DesignState = Readonly<{
  canvases: readonly DesignCanvas[]
  connections: readonly DesignConnection[]
}>

/** An MCP server a harness launch receives. */
export type DesignMcpServer = Readonly<{ name: string; url: string }>

export const DESIGN_MAX_CANVASES = 64
export const DESIGN_MAX_CONNECTIONS = 16

/** Each provider's name, home page and official remote MCP server, when it has one. */
export const designProviderCatalog: Readonly<
  Record<DesignProvider, Readonly<{ name: string; home?: string; mcpUrl?: string }>>
> = Object.freeze({
  'claude-design': { name: 'Claude Design', home: 'https://claude.ai/design' },
  figma: {
    name: 'Figma',
    home: 'https://www.figma.com/files',
    mcpUrl: 'https://mcp.figma.com/mcp',
  },
  canva: { name: 'Canva', home: 'https://www.canva.com/', mcpUrl: 'https://mcp.canva.com/mcp' },
  other: { name: 'Other' },
})

export const emptyDesignState: DesignState = Object.freeze({
  canvases: Object.freeze([]),
  connections: Object.freeze([]),
})

const serverNamePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/
const canvasIdPattern = /^[A-Za-z0-9_-]{1,64}$/

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

function hostIs(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

/** The provider a pasted link belongs to, from its host. */
export function designProviderForUrl(url: string): DesignProvider {
  const host = hostOf(url)
  if (!host) return 'other'
  if (hostIs(host, 'claude.ai') || hostIs(host, 'claude.com')) return 'claude-design'
  if (hostIs(host, 'figma.com')) return 'figma'
  if (hostIs(host, 'canva.com')) return 'canva'
  return 'other'
}

/** True for an https link a canvas may open. */
export function isDesignCanvasUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === ''
  } catch {
    return false
  }
}

/** True for an MCP endpoint: https anywhere, or http on this machine only. */
export function isDesignMcpUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.username !== '' || parsed.password !== '') return false
    if (parsed.protocol === 'https:') return true
    return (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]')
    )
  } catch {
    return false
  }
}

/** A harness-safe MCP server name from what a person typed. */
export function designServerName(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|-+$/g, '')
    .slice(0, 64)
  return serverNamePattern.test(slug) ? slug : 'design'
}

/** The MCP servers every launch receives: the connections turned on for agents. */
export function designMcpServers(state: DesignState): readonly DesignMcpServer[] {
  return state.connections
    .filter((connection) => connection.agents)
    .map((connection) => ({ name: connection.name, url: connection.mcpUrl }))
}

export function decodeDesignCanvas(value: unknown, path: string): DesignCanvas {
  const item = record(value, path)
  exactKeys(item, ['id', 'provider', 'name', 'url'], [], path)
  if (!canvasIdPattern.test(stringValue(item.id, `${path}.id`, 1, 64)))
    fail(`${path}.id`, 'expected [A-Za-z0-9_-]{1,64}')
  literal(item.provider, designProviders, `${path}.provider`)
  stringValue(item.name, `${path}.name`, 1, 128)
  if (!isDesignCanvasUrl(stringValue(item.url, `${path}.url`, 1, 2048)))
    fail(`${path}.url`, 'expected an https link')
  return value as DesignCanvas
}

export function decodeDesignConnection(value: unknown, path: string): DesignConnection {
  const item = record(value, path)
  exactKeys(item, ['provider', 'name', 'mcpUrl', 'agents'], [], path)
  literal(item.provider, designProviders, `${path}.provider`)
  if (!serverNamePattern.test(stringValue(item.name, `${path}.name`, 1, 64)))
    fail(`${path}.name`, 'expected [a-z0-9][a-z0-9_-]{0,63}')
  if (!isDesignMcpUrl(stringValue(item.mcpUrl, `${path}.mcpUrl`, 1, 2048)))
    fail(`${path}.mcpUrl`, 'expected https, or http on this machine')
  literal(item.agents, [true, false], `${path}.agents`)
  return value as DesignConnection
}

export function decodeDesignState(value: unknown, path = 'reply.value'): DesignState {
  const item = record(value, path)
  exactKeys(item, ['canvases', 'connections'], [], path)
  const canvases = list(item.canvases, `${path}.canvases`, DESIGN_MAX_CANVASES, (canvas, at) =>
    decodeDesignCanvas(canvas, at)
  )
  const connections = list(
    item.connections,
    `${path}.connections`,
    DESIGN_MAX_CONNECTIONS,
    (connection, at) => decodeDesignConnection(connection, at)
  )
  const ids = new Set<string>()
  for (const [index, canvas] of canvases.entries()) {
    if (ids.has(canvas.id)) fail(`${path}.canvases[${index}].id`, 'duplicate canvas id')
    ids.add(canvas.id)
  }
  const names = new Set<string>()
  for (const [index, connection] of connections.entries()) {
    if (names.has(connection.name))
      fail(`${path}.connections[${index}].name`, 'duplicate server name')
    names.add(connection.name)
  }
  return value as DesignState
}
