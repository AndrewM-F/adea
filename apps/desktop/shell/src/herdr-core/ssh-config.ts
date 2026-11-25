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

/** Splits one config line into its keyword and arguments, honouring `key=value` and quotes. */
function configWords(line: string): { keyword: string; args: string[] } | undefined {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return undefined
  const match = /^([A-Za-z]+)\s*(?:=\s*|\s+)(.*)$/.exec(trimmed)
  if (!match) return undefined
  const args: string[] = []
  const rest = match[2]!
  const word = /"([^"]*)"|(\S+)/g
  for (let found = word.exec(rest); found; found = word.exec(rest)) {
    const value = found[1] ?? found[2]!
    if (value.startsWith('#')) break
    args.push(value)
  }
  return { keyword: match[1]!.toLowerCase(), args }
}

/** A `Host` argument that names one machine, not a pattern or an exclusion. */
function isConcreteAlias(alias: string): boolean {
  return !/[*?!]/.test(alias) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(alias)
}

/** The files one `Include` argument names: `~` and relative paths as ssh reads them, globs in the last segment. */
function includeTargets(argument: string, home: string): string[] {
  const expanded = argument.startsWith('~/') ? join(home, argument.slice(2)) : argument
  const path = isAbsolute(expanded) ? expanded : join(home, '.ssh', expanded)
  const name = basename(path)
  if (!/[*?]/.test(name)) return [path]
  const directory = dirname(path)
  if (/[*?]/.test(directory) || !existsSync(directory)) return []
  const pattern = new RegExp(
    `^${name
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`
  )
  return readdirSync(directory)
    .filter((entry) => pattern.test(entry))
    .toSorted()
    .map((entry) => join(directory, entry))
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
  const read =
    input.read ??
    ((path: string) => {
      try {
        return statSync(path).isFile() ? readFileSync(path, 'utf8') : undefined
      } catch {
        return undefined
      }
    })
  const aliases: string[] = []
  const seen = new Set<string>()
  const visited = new Set<string>()
  const walk = (path: string, depth: number) => {
    if (depth > MAX_INCLUDE_DEPTH || visited.has(path)) return
    visited.add(path)
    const text = read(path)
    if (text === undefined) return
    for (const line of text.split(/\r?\n/)) {
      const words = configWords(line)
      if (!words) continue
      if (words.keyword === 'host') {
        for (const alias of words.args) {
          if (!isConcreteAlias(alias) || seen.has(alias)) continue
          seen.add(alias)
          aliases.push(alias)
        }
      } else if (words.keyword === 'include') {
        for (const argument of words.args)
          for (const target of includeTargets(argument, input.home)) walk(target, depth + 1)
      }
    }
  }
  walk(input.configPath ?? join(input.home, '.ssh', 'config'), 0)
  return aliases.slice(0, MAX_CONFIG_HOSTS)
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
