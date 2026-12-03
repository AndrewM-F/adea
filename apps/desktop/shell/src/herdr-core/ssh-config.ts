// The person's own SSH setup, read but never changed.
//
// Adding a machine starts from what `~/.ssh/config` already says: pick an
// alias, and ssh itself supplies the host name, user, port, key and any jump
// host. Three things are read here, all without connecting anywhere:
//
//   - the concrete `Host` aliases in the config (and the files it `Include`s),
//     so the add flow can suggest them;
//   - what ssh resolves a host to (`ssh -G`, which evaluates the config and
//     prints the result without opening a connection), so the host key Adea
//     checks is the one ssh will check;
//   - the keys the person's own known_hosts already trusts for that host, so a
//     host they have used for years needs no new fingerprint approval.
//
// Parsing is kept apart from running programs so it can be tested on its own.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'

/** What ssh will actually connect to for a host, after the config is applied. */
export type ResolvedSshHost = Readonly<{
  hostname: string
  port: number
  user?: string
  /** Set when the config names the key by another name (`HostKeyAlias`). */
  hostKeyAlias?: string
  /** Set when the host is only reached through another one (`ProxyJump` / `ProxyCommand`). */
  proxied: boolean
}>

/** One known_hosts line the person's own files hold for a host. */
export type KnownKey = Readonly<{ keyType: string; key: string }>

const KEY_TYPES = new Set([
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'ssh-rsa',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
])
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
/** How deep `Include` may nest, as ssh itself allows. */
const MAX_INCLUDE_DEPTH = 16
/** A config can name many hosts; the add flow only needs the ones a person would pick. */
const MAX_CONFIG_HOSTS = 64
/** known_hosts can hold hundreds of one-off hosts; the picker lists the first few in name order. */
const MAX_KNOWN_HOSTS = 32

/** A `Host` argument that names one machine, not a pattern or an exclusion. */
function isConcreteAlias(alias: string): boolean {
  return !/[*?!]/.test(alias) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(alias)
}

// ─── Discovery, ported from T3 Code ──────────────────────────────────────────
//
// Ported from T3 Code's SSH host discovery (https://github.com/pingdotgg/t3code,
// packages/ssh/src/config.ts at 9b419ae7f490f6e7a626c151ea2c251f47e06882),
// MIT License, Copyright (c) 2026 T3 Tools Inc. Changes: synchronous reads
// through an injectable file system instead of Effect, aliases kept in the order
// the config names them, and every name that reaches the add flow passes
// `isConcreteAlias`, so nothing option-shaped is ever suggested.

/** Where a suggested host came from. */
type DiscoveredSshHostSource = 'ssh-config' | 'known-hosts'

/** A host the person's SSH files name, before ssh resolves it. */
export type DiscoveredSshHost = Readonly<{
  /** What ssh is given: the config alias, or the known_hosts name. */
  alias: string
  /** The config's static `HostName`, or the alias when it has none or ssh must decide. */
  hostname: string
  /** A port known_hosts pins (`[host]:port`); null lets the config (or 22) decide. */
  port: number | null
  source: DiscoveredSshHostSource
}>

/** How discovery reads files; the real file system by default, recorded files in tests. */
export type SshConfigFiles = Readonly<{
  read(path: string): string | undefined
  /** Entry names in a directory, or undefined when it is not a readable directory. */
  list(path: string): readonly string[] | undefined
}>

const systemFiles: SshConfigFiles = {
  read(path) {
    try {
      return statSync(path).isFile() ? readFileSync(path, 'utf8') : undefined
    } catch {
      return undefined
    }
  },
  list(path) {
    try {
      return statSync(path).isDirectory() ? readdirSync(path) : undefined
    } catch {
      return undefined
    }
  },
}

/**
 * Mirrors OpenSSH readconf: the keyword may be followed by one optional "=", then the arguments
 * are split like misc.c argv_split() with quotes, the escapes \\ \" \' and unquoted "\ ", and "#"
 * starting a comment only at the start of a token. Invalid quoting leaves the arguments unknown.
 */
export function parseSshConfigLine(
  line: string
): { directive: string; args: string[] | null } | null {
  const match = /^[ \t\r]*([^ \t\r=]+)[ \t\r]*=?[ \t\r]*(.*)$/su.exec(
    line.replace(/[ \t\r\f]+$/u, '')
  )
  if (!match || match[1]!.startsWith('#')) return null
  const directive = match[1]!.toLowerCase()
  const args: string[] = []
  const rest = match[2]!
  let token: string | null = null
  let quote: string | null = null
  for (let index = 0; index < rest.length; index += 1) {
    const char = rest[index]!
    const next = rest[index + 1]
    if (
      char === '\\' &&
      (next === '"' || next === "'" || next === '\\' || (quote === null && next === ' '))
    ) {
      token = (token ?? '') + next
      index += 1
    } else if (quote !== null) {
      if (char === quote) quote = null
      else token = (token ?? '') + char
    } else if (char === '"' || char === "'") {
      quote = char
      token ??= ''
    } else if (char === ' ' || char === '\t') {
      if (token !== null) {
        args.push(token)
        token = null
      }
    } else if (char === '#' && token === null) {
      break
    } else {
      token = (token ?? '') + char
    }
  }
  if (quote !== null) return { directive, args: null }
  if (token !== null) args.push(token)
  return { directive, args }
}

function hasSshPattern(value: string): boolean {
  return value.includes('*') || value.includes('?') || value.startsWith('!')
}

function hasGlobWildcard(value: string): boolean {
  return value.includes('*') || value.includes('?')
}

const utf8 = new TextEncoder()

function globBytes(value: string): string {
  return Array.from(utf8.encode(value), (byte) => String.fromCharCode(byte)).join('')
}

/** OpenSSH matches Include globs and Host patterns on UTF-8 bytes, so `?` consumes one byte. */
function globMatcher(pattern: string): (value: string) => boolean {
  const escaped = globBytes(pattern).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const regex = new RegExp(`^${escaped.replace(/\\\*/gu, '[^]*').replace(/\\\?/gu, '.')}$`, 'u')
  return (value) => regex.test(globBytes(value))
}

/** The paths an Include glob names, as OpenSSH's glob(3) would: byte-sorted, dot files only by name. */
function expandGlob(pattern: string, files: SshConfigFiles): string[] {
  if (!hasGlobWildcard(pattern)) return files.read(pattern) !== undefined ? [pattern] : []
  const directoryPattern = dirname(pattern)
  const basePattern = basename(pattern)
  const directories = hasGlobWildcard(directoryPattern)
    ? expandDirectories(directoryPattern, files)
    : [directoryPattern]
  const matches = globMatcher(basePattern)
  const matched: string[] = []
  for (const directory of directories) {
    for (const entry of files.list(directory) ?? []) {
      if (entry.startsWith('.') && !basePattern.startsWith('.')) continue
      if (matches(entry)) matched.push(join(directory, entry))
    }
  }
  return matched.toSorted((left, right) => {
    const a = globBytes(left)
    const b = globBytes(right)
    return a < b ? -1 : a > b ? 1 : 0
  })
}

/** Directories a glob in the directory part names. */
function expandDirectories(pattern: string, files: SshConfigFiles): string[] {
  if (!hasGlobWildcard(pattern)) return files.list(pattern) !== undefined ? [pattern] : []
  const parents = expandDirectories(dirname(pattern), files)
  const matches = globMatcher(basename(pattern))
  const found: string[] = []
  for (const parent of parents)
    for (const entry of files.list(parent) ?? [])
      if (!entry.startsWith('.') && matches(entry) && files.list(join(parent, entry)) !== undefined)
        found.push(join(parent, entry))
  return found.toSorted()
}

type HostCondition = readonly string[] | null

type HostRule = Readonly<{
  conditions: readonly HostCondition[]
  /** null: an unreadable Include that may set any directive. */
  directive: 'hostname' | 'port' | null
  value: string | null
}>

function matchesHostPatterns(alias: string, patterns: readonly string[]): boolean {
  let matched = false
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!')
    const hostPattern = negated ? pattern.slice(1) : pattern
    const matches =
      hostPattern === '*' ||
      (hasSshPattern(hostPattern) ? globMatcher(hostPattern)(alias) : hostPattern === alias)
    if (!matches) continue
    if (negated) return false
    matched = true
  }
  return matched
}

function resolveConfiguredValue(
  alias: string,
  directive: 'hostname' | 'port',
  rules: readonly HostRule[]
): string | null | undefined {
  for (const rule of rules) {
    if (
      (rule.directive !== null && rule.directive !== directive) ||
      rule.conditions.some(
        (condition) => condition !== null && !matchesHostPatterns(alias, condition)
      )
    )
      continue
    // ssh takes the first value; an uncertain earlier value blocks later fallbacks.
    if (rule.conditions.includes(null) || rule.value === null) return null
    return rule.value
  }
  return undefined
}

function resolveConfiguredHostname(alias: string, rules: readonly HostRule[]): string | null {
  const hostname = resolveConfiguredValue(alias, 'hostname', rules) ?? null
  if (hostname === null || /%(?!h)/u.test(hostname) || hostname.includes('$')) return null
  return hostname.replaceAll('%h', alias)
}

/** "*" when the port is uncertain, so the alias still covers every known_hosts port. */
function resolveConfiguredPort(alias: string, rules: readonly HostRule[]): string {
  const port = resolveConfiguredValue(alias, 'port', rules)
  return port === undefined ? '22' : (port ?? '*')
}

function collectConfig(
  path: string,
  state: Readonly<{
    home: string
    files: SshConfigFiles
    visited: Set<string>
    aliases: string[]
    rules: HostRule[]
  }>,
  inherited: readonly HostCondition[],
  depth: number
): void {
  if (depth > MAX_INCLUDE_DEPTH) return
  if (state.visited.has(path)) {
    // Read each file once, but never reuse its rules under a different Include context.
    state.rules.push({ conditions: inherited, directive: null, value: null })
    return
  }
  const text = state.files.read(path)
  if (text === undefined) return
  state.visited.add(path)
  let condition: HostCondition = ['*']
  for (const line of text.split(/\r?\n/u)) {
    const parsed = parseSshConfigLine(line)
    if (!parsed) continue
    const { directive, args } = parsed
    const conditions = [...inherited, condition]
    if (directive === 'host') {
      condition = args
      for (const alias of args ?? [])
        if (isConcreteAlias(alias) && !state.aliases.includes(alias)) state.aliases.push(alias)
    } else if (directive === 'match') {
      condition = null
    } else if (directive === 'hostname') {
      state.rules.push({
        conditions,
        directive: 'hostname',
        value: args?.length === 1 ? args[0]! : null,
      })
    } else if (directive === 'port') {
      const port = args?.length === 1 ? Number(args[0]) : Number.NaN
      state.rules.push({
        conditions,
        directive: 'port',
        value: Number.isInteger(port) && port >= 1 && port <= 65_535 ? String(port) : null,
      })
    } else if (directive === 'include') {
      if (args === null) {
        state.rules.push({ conditions, directive: null, value: null })
        continue
      }
      for (const argument of args) {
        if (
          /%|\$\{|\[/u.test(argument) ||
          (argument.startsWith('~') && !/^~(?=$|\/|\\)/u.test(argument))
        ) {
          state.rules.push({ conditions, directive: null, value: null })
          continue
        }
        const expanded = argument.replace(/^~(?=$|\/|\\)/u, () => state.home)
        const pattern = isAbsolute(expanded) ? expanded : join(state.home, '.ssh', expanded)
        for (const target of expandGlob(pattern, state.files))
          collectConfig(target, state, conditions, depth + 1)
      }
    }
  }
}

type KnownHost = Readonly<{ hostname: string; port: number | null }>

function parseKnownHostsHost(raw: string): KnownHost | null {
  const bracket = /^\[([^\]]+)\]:(\d+)$/u.exec(raw)
  if (bracket?.[1]) {
    const port = Number(bracket[2])
    return port >= 1 && port <= 65_535 ? { hostname: bracket[1], port } : null
  }
  if (!raw.includes(':')) return { hostname: raw, port: null }
  const first = raw.indexOf(':')
  const last = raw.lastIndexOf(':')
  return { hostname: first === last ? raw.slice(0, last) : raw, port: null }
}

/**
 * The hosts a known_hosts file names in the clear. Hashed (`|1|`) lines cannot be read back to a
 * name, and wildcard or negated names are rules, so both are skipped; `@revoked` lines name no
 * host to suggest.
 */
export function parseKnownHosts(raw: string): KnownHost[] {
  const hosts = new Map<string, KnownHost>()
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const withoutMarker = trimmed.replace(/^@cert-authority\s+/u, '')
    const [field = ''] = withoutMarker.split(/\s+/u)
    if (field.length === 0 || field.startsWith('|') || field.startsWith('@')) continue
    for (const rawHost of field.split(',')) {
      const parsed = parseKnownHostsHost(rawHost.trim())
      if (parsed === null) continue
      const hostname = parsed.hostname.trim()
      if (hostname.length === 0 || hasSshPattern(hostname)) continue
      hosts.set(`${hostname}\u0000${parsed.port ?? ''}`, { hostname, port: parsed.port })
    }
  }
  return [...hosts.values()].toSorted(
    (left, right) =>
      left.hostname.localeCompare(right.hostname) || (left.port ?? 0) - (right.port ?? 0)
  )
}

/**
 * The hosts a person's SSH files name: the config's concrete `Host` aliases (following `Include`
 * as OpenSSH does), then the known_hosts names no alias already covers. Nothing is connected to
 * and no program runs; `ssh -G` later says where each one really goes.
 */
export function discoverSshHosts(input: {
  home: string
  configPath?: string
  knownHostsPaths?: readonly string[]
  files?: SshConfigFiles
}): DiscoveredSshHost[] {
  const files = input.files ?? systemFiles
  const aliases: string[] = []
  const rules: HostRule[] = []
  collectConfig(
    input.configPath ?? join(input.home, '.ssh', 'config'),
    { home: input.home, files, visited: new Set(), aliases, rules },
    [],
    0
  )
  const discovered: DiscoveredSshHost[] = []
  const names = new Set<string>()
  const destinations = new Set<string>()
  for (const alias of aliases.slice(0, MAX_CONFIG_HOSTS)) {
    const hostname = resolveConfiguredHostname(alias, rules)
    const port = resolveConfiguredPort(alias, rules)
    for (const name of hostname === null ? [alias] : [alias, hostname]) {
      names.add(name.toLowerCase())
      destinations.add(`${name.toLowerCase()}\u0000${port}`)
    }
    discovered.push({ alias, hostname: hostname ?? alias, port: null, source: 'ssh-config' })
  }
  const knownPaths = input.knownHostsPaths ?? [
    join(input.home, '.ssh', 'known_hosts'),
    join(input.home, '.ssh', 'known_hosts2'),
  ]
  const seen = new Set<string>()
  let fromKnown = 0
  for (const path of knownPaths) {
    for (const { hostname, port } of parseKnownHosts(files.read(path) ?? '')) {
      const name = hostname.toLowerCase()
      // A port-less entry connects as `ssh <host>`, so a matching alias's Port applies to it.
      if (
        port === null
          ? names.has(name)
          : destinations.has(`${name}\u0000${port}`) || destinations.has(`${name}\u0000*`)
      )
        continue
      const key = `${name}\u0000${port ?? ''}`
      if (seen.has(key) || !isConcreteAlias(hostname) || fromKnown >= MAX_KNOWN_HOSTS) continue
      seen.add(key)
      fromKnown += 1
      discovered.push({ alias: hostname, hostname, port, source: 'known-hosts' })
    }
  }
  return discovered
}

/**
 * The concrete aliases a config names, in the order they appear, following `Include`. Patterns
 * (`Host *`, `Host *.corp`) and exclusions (`!bastion`) are left out: they are rules, not machines.
 */
export function listConfigAliases(input: {
  home: string
  configPath?: string
  read?: (path: string) => string | undefined
}): string[] {
  const files: SshConfigFiles = input.read
    ? { read: input.read, list: systemFiles.list }
    : systemFiles
  return discoverSshHosts({
    home: input.home,
    ...(input.configPath !== undefined ? { configPath: input.configPath } : {}),
    knownHostsPaths: [],
    files,
  }).map((host) => host.alias)
}

/** Parses `ssh -G` output: one lowercase keyword and its value per line. */
export function parseResolvedHost(output: string): ResolvedSshHost | undefined {
  const values = new Map<string, string>()
  for (const line of output.split('\n')) {
    const space = line.indexOf(' ')
    if (space <= 0) continue
    const keyword = line.slice(0, space)
    if (!values.has(keyword)) values.set(keyword, line.slice(space + 1).trim())
  }
  const hostname = values.get('hostname')
  const port = Number(values.get('port') ?? '22')
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  const user = values.get('user')
  const alias = values.get('hostkeyalias')
  const jump = values.get('proxyjump')
  const command = values.get('proxycommand')
  return {
    hostname,
    port,
    ...(user ? { user } : {}),
    ...(alias && alias !== 'none' ? { hostKeyAlias: alias } : {}),
    proxied:
      (jump !== undefined && jump !== 'none') || (command !== undefined && command !== 'none'),
  }
}

/**
 * The name and port ssh looks a host up by in known_hosts. With `HostKeyAlias` that is the alias
 * alone, never bracketed with the port; otherwise the host name, with the port when it is not 22.
 */
export function knownHostsLookup(resolved: ResolvedSshHost): { host: string; port: number } {
  return resolved.hostKeyAlias
    ? { host: resolved.hostKeyAlias, port: 22 }
    : { host: resolved.hostname, port: resolved.port }
}

/**
 * The plain key lines in `ssh-keygen -F` output. A host with a revoked key is trusted for nothing:
 * the whole answer is empty then, so a key the person revoked can never come back through here.
 * Certificate authority lines are skipped: they vouch for other keys, which Adea's file does not
 * model.
 */
export function parseKnownKeys(output: string): KnownKey[] {
  const keys: KnownKey[] = []
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const fields = line.split(/\s+/)
    if (fields[0] === '@revoked') return []
    if (fields[0]!.startsWith('@')) continue
    const keyType = fields[1]
    const key = fields[2]
    if (!keyType || !key || !KEY_TYPES.has(keyType) || !BASE64.test(key)) continue
    if (!keys.some((known) => known.key === key)) keys.push({ keyType, key })
  }
  return keys
}

/** The person's own known_hosts files, the ones ssh reads by default. */
export function personalKnownHostsFiles(home: string): string[] {
  return [join(home, '.ssh', 'known_hosts'), join(home, '.ssh', 'known_hosts2')].filter((path) =>
    existsSync(path)
  )
}
