// Keeps a harness Adea launches from loading the person's own hooks, plugins and MCP servers
// (M18 A37, adea-ai/adea#262). Claude Code is isolated by its own flags (claude-stream-driver.ts).
// Codex and OpenCode have no single "ignore my config" switch, so each launch turns off what they
// would load, by name, with the harness's own override mechanisms:
//
// - Codex: `--disable hooks` (every hook source: config.toml `[hooks]`, `hooks.json`, project and
//   plugin hooks), `--disable plugins` (plugin MCP servers and hooks), `-c notify=[]` (the
//   turn-complete program), and one `-c mcp_servers={<name>={enabled=false},...}` naming every MCP
//   server Codex itself reports for that folder (`codex mcp list --json`, which includes trusted
//   project layers). The inline table is merged into each server's own entry, so an empty one does
//   nothing. A dotted `-c mcp_servers.<name>.enabled=false` is not used: Codex splits that key on
//   every `.` and ignores TOML quoting, so a name with a dot or a space makes a new server with no
//   transport and Codex refuses to start.
// - OpenCode: `--pure` (no external plugins, which are OpenCode's hooks) and
//   `OPENCODE_CONFIG_CONTENT` with `enabled: false` for every MCP server OpenCode resolves for that
//   folder (`opencode --pure debug config`; the content layer is merged over global and project
//   config).
//
// Both were checked against the real CLIs (codex-cli 0.172.0, opencode 1.19.6): a planted user MCP
// server, project MCP server, hook and plugin all ran without these and none ran with them.
//
// The listing runs the harness's own read-only config command in the session folder, so the names
// are the ones that launch would load. It fails closed: when the names cannot be read the launch
// is refused, never started with the person's servers on. A workspace opted in to its native
// settings gets none of this, as with Claude.
import { withTelemetryOptOut } from '../../telemetry-opt-out'

const PROBE_TIMEOUT_MS = 20_000
const PROBE_MAX_BYTES = 4 * 1024 * 1024

type Environment = Readonly<Record<string, string | undefined>>

/** Runs one read-only config listing of the harness and returns what it printed. */
export type ConfigProbe = (
  argv: readonly string[],
  options: Readonly<{ cwd: string; env: Environment }>
) => Promise<Readonly<{ exitCode: number | null; stdout: string }>>

export type NativeConfigIsolation =
  | Readonly<{ ok: true; args: readonly string[]; env: Readonly<Record<string, string>> }>
  | Readonly<{ ok: false; message: string }>

const NONE: NativeConfigIsolation = { ok: true, args: [], env: {} }

/** The families this module isolates. Claude isolates through its own driver; others load none. */
function isolatesNativeConfig(family: string | undefined): boolean {
  return family === 'codex' || family === 'opencode'
}

/** A bare TOML key, or a quoted one; undefined for a name no override can carry safely. */
export function tomlKey(name: string): string | undefined {
  if (name.length === 0 || name.length > 256) return undefined
  if (/^[A-Za-z0-9_-]+$/.test(name)) return name
  // A TOML basic string: quote and backslash escaped, no control characters at all.
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return undefined
  }
  return `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** The Codex flags that turn off hooks, plugins, notify and each named MCP server. */
export function codexIsolationArgs(serverNames: readonly string[]): string[] | undefined {
  const args = ['--disable', 'hooks', '--disable', 'plugins', '-c', 'notify=[]']
  const entries: string[] = []
  for (const name of serverNames) {
    const key = tomlKey(name)
    if (key === undefined) return undefined
    entries.push(`${key}={enabled=false}`)
  }
  if (entries.length > 0) args.push('-c', `mcp_servers={${entries.join(',')}}`)
  return args
}

/**
 * The `OPENCODE_CONFIG_CONTENT` that turns off each named MCP server, layered over any content the
 * person already set; undefined when their content is not a JSON object.
 */
export function opencodeConfigContent(
  serverNames: readonly string[],
  existing: string | undefined
): string | undefined {
  let base: Record<string, unknown> = {}
  if (existing !== undefined && existing.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(existing)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
      base = parsed as Record<string, unknown>
    } catch {
      return undefined
    }
  }
  const current = base['mcp']
  const mcp: Record<string, unknown> =
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {}
  for (const name of serverNames) {
    const entry = mcp[name]
    mcp[name] = {
      ...(entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}),
      enabled: false,
    }
  }
  return JSON.stringify({ ...base, mcp })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** MCP server names from `codex mcp list --json`, or undefined when the output is not that list. */
export function codexServerNames(stdout: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (!Array.isArray(parsed)) return undefined
    const names: string[] = []
    for (const server of parsed) {
      if (!isRecord(server) || typeof server['name'] !== 'string') return undefined
      names.push(server['name'])
    }
    return names
  } catch {
    return undefined
  }
}

/** MCP server names from `opencode debug config`, or undefined when it is not a config object. */
export function opencodeServerNames(stdout: string): string[] | undefined {
  // OpenCode may print a log line before the JSON; the config is the first `{` to the end.
  const start = stdout.indexOf('{')
  if (start < 0) return undefined
  try {
    const parsed: unknown = JSON.parse(stdout.slice(start))
    if (!isRecord(parsed)) return undefined
    const mcp = parsed['mcp']
    if (mcp === undefined) return []
    return isRecord(mcp) ? Object.keys(mcp) : undefined
  } catch {
    return undefined
  }
}

/** The production probe: one fixed argv, no shell, bounded in time and output. */
const spawnConfigProbe: ConfigProbe = async (argv, options) => {
  const child = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: withTelemetryOptOut(options.env as Record<string, string>),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const timer = setTimeout(() => child.kill(), PROBE_TIMEOUT_MS)
  try {
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > PROBE_MAX_BYTES) {
        child.kill()
        return { exitCode: null, stdout: '' }
      }
      chunks.push(value)
    }
    const exitCode = await child.exited
    return { exitCode, stdout: Buffer.concat(chunks).toString('utf8') }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * What a launch of this harness adds so it loads none of the person's own hooks, plugins or MCP
 * servers: flags that go right after the executable, and environment for the child. Nothing for a
 * workspace opted in to its native settings, or for a family this module does not cover.
 */
export async function nativeConfigIsolation(
  input: Readonly<{
    family: string | undefined
    executable: string
    cwd: string
    env: Environment
    nativeSettings?: boolean
    probe?: ConfigProbe
  }>
): Promise<NativeConfigIsolation> {
  if (input.nativeSettings === true || !isolatesNativeConfig(input.family)) return NONE
  const probe = input.probe ?? spawnConfigProbe
  const refused = (what: string): NativeConfigIsolation => ({
    ok: false,
    message: `could not read ${what} to keep the person's own configuration out of this run`,
  })
  if (input.family === 'codex') {
    const listed = await probe([input.executable, 'mcp', 'list', '--json'], input).catch(
      () => undefined
    )
    const names = listed?.exitCode === 0 ? codexServerNames(listed.stdout) : undefined
    if (!names) return refused("Codex's MCP servers")
    const args = codexIsolationArgs(names)
    return args ? { ok: true, args, env: {} } : refused("Codex's MCP server names")
  }
  const listed = await probe([input.executable, '--pure', 'debug', 'config'], input).catch(
    () => undefined
  )
  if (listed && listed.exitCode !== null && listed.exitCode !== 0) {
    // OpenCode 2 changes the isolation interface. A version query can explain the refusal,
    // but must never turn a failed isolation probe into an unprotected launch.
    const version = await probe([input.executable, '--version'], input).catch(() => undefined)
    if (
      version?.exitCode === 0 &&
      /^(?:opencode )?v?2\.\d+\.\d+(?:[-+][\w.+-]+)?$/i.test(version.stdout.trim())
    )
      return {
        ok: false,
        message:
          'OpenCode 2.x rejected the isolation command. Select an OpenCode executable that supports --pure, such as the verified 1.19.6.',
      }
  }
  const names = listed?.exitCode === 0 ? opencodeServerNames(listed.stdout) : undefined
  if (!names) return refused("OpenCode's MCP servers")
  const content = opencodeConfigContent(names, input.env['OPENCODE_CONFIG_CONTENT'])
  return content === undefined
    ? refused('OPENCODE_CONFIG_CONTENT')
    : { ok: true, args: ['--pure'], env: { OPENCODE_CONFIG_CONTENT: content } }
}
