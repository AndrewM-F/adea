// The MCP servers a harness launch receives from Adea, written in each harness's own config form.
// Two kinds: a Streamable HTTP endpoint the harness connects and signs in to itself (the Design
// app's Figma and Canva connections), and a local stdio server Adea starts the harness with (Adea
// Design's OpenPencil session for the project). Nothing here reads or writes a person's config
// files: every form is a per-launch flag, environment value, ACP `session/new` field or a
// per-session file under Adea's own data folder (launch-files.ts).
//
// Forms, each checked against the harness's own docs or CLI:
// - Claude Code: `--mcp-config <file>` (a terminal launch) or `<json>` (a stream run) with
//   `{ mcpServers: { <name>: { type: "http", url } | { type: "stdio", command, args, env } } }`. Stream runs add
//   `--strict-mcp-config`, so these are the only servers they get; terminal runs keep the person's
//   own servers too.
// - Codex: `-c mcp_servers={<name>={command="…",args=[…],env={…}}}` (stdio) or `{url="…"}`
//   (Streamable HTTP), the same form the isolation flags use (native-config-isolation.ts). The two
//   are folded into one override (`mergeCodexMcpOverrides`) so neither replaces the other.
// - ACP agents: `session/new` `mcpServers`. Every ACP agent takes stdio servers (the protocol's
//   baseline); HTTP only where the agent advertises `mcpCapabilities.http`.
// Other terminal harnesses get none: Pi has no MCP, OpenCode's isolation denies every MCP server
// on 2.x, and Gemini CLI, Antigravity and the rest read MCP servers only from settings files Adea
// does not change.
import { tomlKey } from './native-config-isolation'

export type HarnessMcpServer =
  | Readonly<{ name: string; url: string }>
  | Readonly<{
      name: string
      command: string
      args: readonly string[]
      env: Readonly<Record<string, string>>
    }>

type StdioMcpServer = Extract<HarnessMcpServer, { command: string }>

function isStdioMcpServer(server: HarnessMcpServer): server is StdioMcpServer {
  return 'command' in server
}

/**
 * The pane slot reads the same runtime session ID that an installed app's stdio server
 * receives. External HTTP connections retain their original config.
 */
export function appMcpServersForAgentPane(
  servers: readonly HarnessMcpServer[],
  runtimeSessionId: string | undefined
): readonly HarnessMcpServer[] {
  if (!runtimeSessionId) return servers
  return servers.map((server) =>
    isStdioMcpServer(server)
      ? { ...server, env: { ...server.env, ADEA_APP_AGENT_PANE_SESSION_ID: runtimeSessionId } }
      : server
  )
}

/** Claude Code's `--mcp-config` document for these servers. */
export function claudeMcpConfig(servers: readonly HarnessMcpServer[]): string {
  const mcpServers = Object.fromEntries(
    servers.map((server) => [
      server.name,
      isStdioMcpServer(server)
        ? { type: 'stdio', command: server.command, args: [...server.args], env: { ...server.env } }
        : { type: 'http', url: server.url },
    ])
  )
  return JSON.stringify({ mcpServers })
}

/** A TOML basic string: quotes, backslashes and control characters escaped. */
export function tomlString(value: string): string {
  let out = '"'
  for (const char of value) {
    const code = char.codePointAt(0)!
    if (char === '"') out += '\\"'
    else if (char === '\\') out += '\\\\'
    else if (code < 0x20 || code === 0x7f)
      out += `\\u${code.toString(16).padStart(4, '0').toUpperCase()}`
    else out += char
  }
  return `${out}"`
}

/**
 * The Codex `-c` override that adds these servers, or nothing when there are none. A server whose
 * name or env key no TOML key can carry is left out rather than guessed.
 */
export function codexMcpArgs(servers: readonly HarnessMcpServer[]): string[] {
  const entries: string[] = []
  for (const server of servers) {
    const key = tomlKey(server.name)
    if (key === undefined) continue
    if (!isStdioMcpServer(server)) {
      entries.push(`${key}={url=${tomlString(server.url)}}`)
      continue
    }
    const env: string[] = []
    let skip = false
    for (const [name, value] of Object.entries(server.env)) {
      const envKey = tomlKey(name)
      if (envKey === undefined) skip = true
      else env.push(`${envKey}=${tomlString(value)}`)
    }
    if (skip) continue
    const args = server.args.map(tomlString).join(',')
    entries.push(
      `${key}={command=${tomlString(server.command)},args=[${args}],env={${env.join(',')}}}`
    )
  }
  return entries.length > 0 ? ['-c', `mcp_servers={${entries.join(',')}}`] : []
}

/** Splits a TOML inline table's body at its top-level commas, outside strings and nested values. */
function topLevelEntries(body: string): string[] {
  const entries: string[] = []
  let depth = 0
  let quoted = false
  let start = 0
  for (let index = 0; index < body.length; index++) {
    const char = body[index]
    if (quoted) {
      if (char === '\\') index++
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === '{' || char === '[') depth++
    else if (char === '}' || char === ']') depth--
    else if (char === ',' && depth === 0) {
      entries.push(body.slice(start, index))
      start = index + 1
    }
  }
  if (body.slice(start).trim() !== '') entries.push(body.slice(start))
  return entries
}

/** An entry's key: everything before its first `=` outside a quoted key. */
function entryKey(entry: string): string {
  let quoted = false
  for (let index = 0; index < entry.length; index++) {
    const char = entry[index]
    if (quoted) {
      if (char === '\\') index++
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === '=') return entry.slice(0, index).trim()
  }
  return entry.trim()
}

/**
 * Codex argv with every `-c mcp_servers={...}` folded into one, at the first one's place. The
 * isolation's override turns the person's servers off and Adea's adds its own; Codex applies `-c`
 * values one after another, so two would leave only the last. Where both name the same server, the
 * earlier entry (the isolation's) is kept, so an added server never turns a person's server back on.
 */
export function mergeCodexMcpOverrides(argv: readonly string[]): string[] {
  const entries = new Map<string, string>()
  const out: string[] = []
  let placed = -1
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index + 1]
    if (argv[index] === '-c' && value?.startsWith('mcp_servers={') && value.endsWith('}')) {
      for (const entry of topLevelEntries(value.slice('mcp_servers={'.length, -1))) {
        const key = entryKey(entry)
        if (!entries.has(key)) entries.set(key, entry.trim())
      }
      if (placed < 0) {
        placed = out.length
        out.push('-c', '')
      }
      index++
      continue
    }
    out.push(argv[index]!)
  }
  if (placed >= 0) out[placed + 1] = `mcp_servers={${[...entries.values()].join(',')}}`
  return out
}

/**
 * The per-launch flags that hand a terminal harness these servers; empty for families that take
 * none. Claude Code's document goes in a file (`writeConfig` returns its path) when one can be
 * written: inline, an app's stdio server made the typed line longer than a terminal line.
 */
export function terminalMcpArgs(
  family: string | undefined,
  servers: readonly HarnessMcpServer[],
  writeConfig?: (json: string) => string | undefined
): string[] {
  if (servers.length === 0) return []
  if (family === 'claude-code') {
    const json = claudeMcpConfig(servers)
    return ['--mcp-config', writeConfig?.(json) ?? json]
  }
  if (family === 'codex') return codexMcpArgs(servers)
  return []
}

type AcpEnvVariable = Readonly<{ name: string; value: string }>
export type AcpMcpServer =
  | Readonly<{ type: 'http'; name: string; url: string; headers: readonly AcpEnvVariable[] }>
  | Readonly<{
      name: string
      command: string
      args: readonly string[]
      env: readonly AcpEnvVariable[]
    }>

/** ACP `session/new` entries: every stdio server, HTTP ones only for an agent that takes them. */
export function acpMcpServers(
  servers: readonly HarnessMcpServer[],
  takesHttp: boolean
): AcpMcpServer[] {
  return servers.flatMap((server): AcpMcpServer[] => {
    if (isStdioMcpServer(server))
      return [
        {
          name: server.name,
          command: server.command,
          args: [...server.args],
          env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
        },
      ]
    return takesHttp ? [{ type: 'http', name: server.name, url: server.url, headers: [] }] : []
  })
}
