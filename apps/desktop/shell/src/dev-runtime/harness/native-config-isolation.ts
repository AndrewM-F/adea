// Keeps a harness Adea launches from loading the person's own hooks, plugins and MCP servers
// (M18 A37, adea-ai/adea#262). Claude Code is isolated by its own flags (claude-stream-driver.ts).
// Codex and OpenCode have no single "ignore my config" switch, so each launch turns off what they
// would load, by name, with the harness's own override mechanisms:
//
// - Codex: `--disable hooks` (every hook source: config.toml `[hooks]`, `hooks.json`, project and
//   plugin hooks), `--disable plugins` (plugin MCP servers and hooks), `-c notify=[]` (the
//   turn-complete program), and one `-c mcp_servers={<name>={enabled=false},...}` naming every MCP
//   server Codex itself reports for that folder with plugins off (`codex --disable plugins mcp list
//   --json`, which includes trusted project layers). The inline table is merged into each server's own entry, so an empty one does
//   nothing. A dotted `-c mcp_servers.<name>.enabled=false` is not used: Codex splits that key on
//   every `.` and ignores TOML quoting, so a name with a dot or a space makes a new server with no
//   transport and Codex refuses to start.
// - OpenCode: `--pure` (no external plugins, which are OpenCode's hooks) and
//   `OPENCODE_CONFIG_CONTENT` with `enabled: false` for every MCP server OpenCode resolves for that
//   folder (`opencode --pure debug config`; the content layer is merged over global and project
//   config).
//
// - OpenCode 2.x has no `--pure` (so `--pure debug config` fails; its `debug config` lists config
//   sources, not the resolved config), and ignores `enabled: false` content for this. It has
//   policies instead: `mcp.use` and `plugin.use` deny statements remove a server or plugin
//   however it was configured, and a broader config's statements are evaluated after a
//   narrower one's, so a global deny beats any project allow. Each launch therefore points OpenCode
//   at a per-launch config home (`XDG_CONFIG_HOME`) whose `opencode/opencode.json` is the person's
//   own global config with three statements appended last: deny every MCP server, deny every
//   plugin, allow OpenCode's built-in `opencode.*` plugins back (providers and the policy plugin
//   live there). Every other entry of the person's config home is linked in unchanged, so git, gh
//   and the rest still see their own settings. `opencode debug paths config` must then name that
//   home, or the launch is refused. Windows is refused for now (links there need privileges).
//
// Both were checked against the real CLIs (codex-cli 0.172.0, opencode 1.19.6, and opencode 2.4.3
// for the policy home): a planted user MCP server, project MCP server, hook and plugin all ran
// without these and none ran with them.
//
// The listing runs the harness's own read-only config command in the session folder, so the names
// are the ones that launch would load. It fails closed: when the names cannot be read the launch
// is refused, never started with the person's servers on. A workspace opted in to its native
// settings gets none of this, as with Claude.
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

import { withTelemetryOptOut } from '../../telemetry-opt-out'
import { isRecord } from '../../is-record'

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
    /** Where OpenCode 2.x per-launch config homes are kept; tests point it at a temp folder. */
    isolationRoot?: string
  }>
): Promise<NativeConfigIsolation> {
  if (input.nativeSettings === true || !isolatesNativeConfig(input.family)) return NONE
  const probe = input.probe ?? spawnConfigProbe
  const refused = (what: string): NativeConfigIsolation => ({
    ok: false,
    message: `could not read ${what} to keep the person's own configuration out of this run`,
  })
  if (input.family === 'codex') {
    // Listed with plugins off, as the launch runs: a plugin's servers (the ChatGPT app's
    // `codex_app` and `cua_repl`) are not there then, and naming one makes a server with no
    // transport, so Codex refuses to start.
    const listed = await probe(
      [input.executable, '--disable', 'plugins', 'mcp', 'list', '--json'],
      input
    ).catch(() => undefined)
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
      return opencodeV2Isolation({ ...input, probe })
  }
  const names = listed?.exitCode === 0 ? opencodeServerNames(listed.stdout) : undefined
  if (!names) return refused("OpenCode's MCP servers")
  const content = opencodeConfigContent(names, input.env['OPENCODE_CONFIG_CONTENT'])
  return content === undefined
    ? refused('OPENCODE_CONFIG_CONTENT')
    : { ok: true, args: ['--pure'], env: { OPENCODE_CONFIG_CONTENT: content } }
}

const OPENCODE_V2_REFUSAL =
  'OpenCode 2.x rejected the isolation command. Select an OpenCode executable that supports --pure, such as the verified 1.19.6.'

/** The policy statements an isolated OpenCode 2.x launch appends last (last match wins). */
export const OPENCODE_V2_ISOLATION_POLICIES: readonly Readonly<{
  action: string
  resource: string
  effect: 'allow' | 'deny'
}>[] = [
  { action: 'mcp.use', resource: '*', effect: 'deny' },
  { action: 'plugin.use', resource: '*', effect: 'deny' },
  { action: 'plugin.use', resource: 'opencode.*', effect: 'allow' },
]

/** The global config files OpenCode 2.x reads from a config home, in the order it prefers them. */
const OPENCODE_GLOBAL_FILES = ['opencode.jsonc', 'opencode.json', 'config.json'] as const

/**
 * The person's global OpenCode config with the isolation policies appended after their own, or
 * undefined when it is not a JSONC object (the launch is then refused rather than guessed at).
 * The older `experimental.policies` key merges into `policies`, so it is folded in first.
 */
export function opencodeV2IsolatedConfig(source: string | undefined): string | undefined {
  let base: Record<string, unknown> = {}
  if (source !== undefined && source.trim() !== '') {
    let parsed: unknown
    try {
      parsed = Bun.JSONC.parse(source)
    } catch {
      return undefined
    }
    if (!isRecord(parsed)) return undefined
    base = { ...parsed }
  }
  const own = base['policies']
  if (own !== undefined && !Array.isArray(own)) return undefined
  const experimental = base['experimental']
  let legacy: unknown[] = []
  if (isRecord(experimental) && experimental['policies'] !== undefined) {
    if (!Array.isArray(experimental['policies'])) return undefined
    legacy = experimental['policies']
    const { policies: _moved, ...rest } = experimental
    base['experimental'] = rest
  }
  base['policies'] = [
    ...legacy,
    ...((own as unknown[] | undefined) ?? []),
    ...OPENCODE_V2_ISOLATION_POLICIES,
  ]
  return `${JSON.stringify(base, null, 2)}\n`
}

function personConfigHome(env: Environment): string {
  const set = env['XDG_CONFIG_HOME']
  return set && set.trim() !== '' ? resolve(set) : join(env['HOME'] ?? homedir(), '.config')
}

/**
 * Builds (or reuses) the per-launch config home for an isolated OpenCode 2.x launch. The folder is
 * named by the hash of what it holds, so a repeat launch with the same config reuses it and nothing
 * grows per launch. Owner-only. Returns undefined when the person's config cannot be read safely.
 */
export function prepareOpencodeV2Home(
  input: Readonly<{ env: Environment; root?: string }>
): string | undefined {
  const personHome = personConfigHome(input.env)
  const personOpencode = join(personHome, 'opencode')
  let source: string | undefined
  for (const name of OPENCODE_GLOBAL_FILES) {
    const path = join(personOpencode, name)
    if (existsSync(path)) {
      source = readFileSync(path, 'utf8')
      break
    }
  }
  const config = opencodeV2IsolatedConfig(source)
  if (config === undefined) return undefined
  const entries = existsSync(personHome)
    ? readdirSync(personHome).filter((name) => name !== 'opencode')
    : []
  entries.sort()
  const opencodeEntries = existsSync(personOpencode)
    ? readdirSync(personOpencode).filter(
        (name) => !(OPENCODE_GLOBAL_FILES as readonly string[]).includes(name)
      )
    : []
  opencodeEntries.sort()
  const digest = createHash('sha256')
    .update(personHome)
    .update('\0')
    .update(entries.join('\0'))
    .update('\0')
    .update(opencodeEntries.join('\0'))
    .update('\0')
    .update(config)
    .digest('hex')
    .slice(0, 32)
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user'
  const root = input.root ?? join(tmpdir(), `adea-opencode-isolation-${uid}`)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const stat = lstatSync(root)
  if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return undefined
  if ((stat.mode & 0o077) !== 0) return undefined
  const home = join(root, digest)
  if (existsSync(join(home, '.complete'))) return home
  const staging = `${home}.${process.pid}.${Date.now()}`
  mkdirSync(join(staging, 'opencode'), { recursive: true, mode: 0o700 })
  writeFileSync(join(staging, 'opencode', 'opencode.json'), config, { mode: 0o600 })
  for (const name of entries) symlinkSync(join(personHome, name), join(staging, name))
  // The rest of the person's OpenCode folder (agents, commands, themes, files a `{file:}` value
  // names) is linked in too; only the config files are replaced. Plugins there are denied by policy.
  for (const name of opencodeEntries)
    symlinkSync(join(personOpencode, name), join(staging, 'opencode', name))
  writeFileSync(join(staging, '.complete'), '', { mode: 0o600 })
  try {
    renameSync(staging, home)
  } catch {
    // Another launch finished the same folder first; theirs holds the same content.
    if (!existsSync(join(home, '.complete'))) return undefined
  }
  return home
}

/** Whether `opencode debug paths config` printed a path inside the isolated home. */
export function opencodeConfigPathInside(stdout: string, home: string): boolean {
  const printed = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .at(-1)
  if (!printed) return false
  // `debug paths config` prints the bare path; with a label it is the last field.
  const path = printed.split(/\s+/).at(-1) ?? ''
  const rel = relative(home, resolve(path))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * OpenCode 2.x isolation: a per-launch config home whose global config denies every MCP server
 * and every non-built-in plugin. The person's own config layers (`OPENCODE_CONFIG`,
 * `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG_CONTENT`) are replaced for the launch, since their rank
 * against a global policy is not documented. Refused on Windows, when the person's global config is
 * not a JSONC object, or when OpenCode does not confirm it reads the isolated home.
 */
export async function opencodeV2Isolation(
  input: Readonly<{
    executable: string
    cwd: string
    env: Environment
    probe: ConfigProbe
    platform?: NodeJS.Platform
    isolationRoot?: string
  }>
): Promise<NativeConfigIsolation> {
  if ((input.platform ?? process.platform) === 'win32')
    return { ok: false, message: OPENCODE_V2_REFUSAL }
  let home: string | undefined
  try {
    home = prepareOpencodeV2Home({ env: input.env, root: input.isolationRoot })
  } catch {
    home = undefined
  }
  if (!home)
    return {
      ok: false,
      message:
        "could not read OpenCode's global configuration to keep the person's own configuration out of this run",
    }
  const env: Record<string, string> = {
    XDG_CONFIG_HOME: home,
    OPENCODE_CONFIG: '',
    // OpenCode makes this folder when it starts and fails on an empty name, so it names the isolated
    // folder instead of being cleared.
    OPENCODE_CONFIG_DIR: join(home, 'opencode'),
    OPENCODE_CONFIG_CONTENT: '',
  }
  const confirmed = await input
    .probe([input.executable, 'debug', 'paths', 'config'], {
      cwd: input.cwd,
      env: { ...input.env, ...env },
    })
    .catch(() => undefined)
  if (confirmed?.exitCode !== 0 || !opencodeConfigPathInside(confirmed.stdout, home))
    return {
      ok: false,
      message:
        "OpenCode 2.x did not confirm the isolated configuration, so the person's own MCP servers and plugins could still load",
    }
  return { ok: true, args: [], env }
}
