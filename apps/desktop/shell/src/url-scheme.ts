// The sign-in callback on Linux and Windows.
//
// On macOS the app bundle declares its URL scheme and Electrobun delivers the URL through
// `open-url`. Linux has neither: a browser that finishes sign-in opens `adea://auth/callback?…`
// through the desktop's URL handlers (xdg-open, GIO), and with no handler registered the person
// gets an "Open With… No Apps available" dialog instead of the app.
//
// So the shell registers itself at boot, per user and without root:
//
// - `<XDG_DATA_HOME>/applications/<identifier>.url-handler.desktop`, a hidden desktop entry whose
//   MimeType is `x-scheme-handler/<scheme>` and whose Exec runs a small forwarder with `%u`;
// - `<XDG_CONFIG_HOME>/mimeapps.list`, whose `[Default Applications]` names that entry for the
//   scheme, so the desktop picks it without asking;
// - the forwarder `<data dir>/open-url-handler.mjs`, run by this app's own Bun. It hands the URL
//   to the running shell over its owner-only instance socket (single-instance.ts), which feeds it
//   to the same strict receiver the macOS `open-url` event feeds. When no shell answers, it starts
//   the app with the URL instead.
//
// Every write is skipped when the file already holds the same bytes, so a boot changes nothing on
// disk once registered. The URL itself is never written anywhere.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { writeFileDurably } from './durable-file'
import { isolatedBunArgs } from './isolated-bun'
import { OPEN_URL_MAX_LENGTH, OPEN_URL_PREFIX } from './single-instance'

/** A source of URLs the OS opened, shaped like Electrobun's `open-url` event. */
export type OpenUrlSource = Readonly<{
  on(name: 'open-url', handler: (payload: unknown) => void): () => void
  emit(url: string): void
}>

export function createOpenUrlSource(): OpenUrlSource {
  const handlers = new Set<(payload: unknown) => void>()
  return {
    on(name, handler) {
      if (name === 'open-url') handlers.add(handler)
      return () => handlers.delete(handler)
    },
    emit(url) {
      for (const handler of handlers) handler({ data: { url } })
    },
  }
}

type OpenUrlApp = Readonly<{ on(name: 'open-url', handler: (payload: unknown) => void): unknown }>

/** The framework's `open-url` event and the Linux forwarder's URLs, as one event. */
export function withOpenUrlSource<T extends OpenUrlApp>(app: T, source: OpenUrlSource): OpenUrlApp {
  return {
    on(name, handler) {
      const native = app.on(name, handler)
      const forwarded = source.on(name, handler)
      return () => {
        forwarded()
        if (typeof native === 'function') (native as () => void)()
      }
    },
  }
}

/** The first argument that is a URL of `scheme` (a cold start opened with the callback). */
export function openUrlFromArgv(argv: readonly string[], scheme: string): string | undefined {
  const prefix = `${scheme}:`
  return argv.find(
    (arg) => arg.toLowerCase().startsWith(prefix) && arg.length <= OPEN_URL_MAX_LENGTH
  )
}

/** The native launcher passes no arguments on, so a Flatpak's start script names the link here. */
const LAUNCH_URL_ENV = 'ADEA_LAUNCH_URL'

/** The link this start was asked to open, from its arguments or its start script. */
export function launchUrl(
  scheme: string,
  argv: readonly string[] = process.argv,
  env: Readonly<Record<string, string | undefined>> = process.env
): string | undefined {
  return openUrlFromArgv([...argv, env[LAUNCH_URL_ENV] ?? ''], scheme)
}

/** Quotes one Exec argument per the Desktop Entry spec. */
function execArg(value: string): string {
  return `"${value.replace(/[\\"`$]/g, (c) => `\\${c}`)}"`
}

/** Escapes a plain string value per the Desktop Entry spec. */
function stringValue(value: string): string {
  return value.replace(/\\/g, '\\\\')
}

export function urlHandlerDesktopEntry(input: {
  name: string
  scheme: string
  bunPath: string
  handlerPath: string
}): string {
  // The desktop runs this in the folder of whatever opened the URL.
  const flags = isolatedBunArgs('/dev/null').join(' ')
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${input.name}`,
    'NoDisplay=true',
    'Terminal=false',
    // Uninstalling leaves this file behind (a package can't reach into a home folder), and a desktop
    // ignores an entry whose program is gone.
    `TryExec=${stringValue(input.bunPath)}`,
    `Exec=${execArg(input.bunPath)} ${flags} ${execArg(input.handlerPath)} %u`,
    `MimeType=x-scheme-handler/${input.scheme};`,
    '',
  ].join('\n')
}

function urlHandlerScript(input: { socketPath: string; launcher?: string }): string {
  return `// Written by Adea at boot (url-scheme.ts). Hands a URL the desktop opened to the running app.
import { createConnection } from 'node:net'
import { spawn } from 'node:child_process'
const url = process.argv[2] ?? ''
const socketPath = ${JSON.stringify(input.socketPath)}
const launcher = ${JSON.stringify(input.launcher ?? null)}
function start() {
  if (!launcher) process.exit(1)
  spawn(launcher, [url], { detached: true, stdio: 'ignore' }).unref()
  process.exit(0)
}
if (!url || url.length > ${OPEN_URL_MAX_LENGTH} || /[\\r\\n]/.test(url)) process.exit(1)
let reply = ''
const socket = createConnection(socketPath)
const timer = setTimeout(() => { socket.destroy(); start() }, 1500)
socket.setEncoding('utf8')
socket.on('connect', () => socket.write(${JSON.stringify(OPEN_URL_PREFIX)} + url + '\\n'))
socket.on('data', (chunk) => { reply += chunk })
socket.on('error', () => { clearTimeout(timer); start() })
socket.on('close', () => {
  clearTimeout(timer)
  if (reply === 'activated\\n') process.exit(0)
  start()
})
`
}

/** Sets `[Default Applications] <mime>=<entry>` in a mimeapps.list, keeping everything else. */
export function withDefaultApplication(list: string, mime: string, entry: string): string {
  const lines = list.length > 0 ? list.replace(/\n$/, '').split('\n') : []
  const header = lines.findIndex((line) => line.trim() === '[Default Applications]')
  const assignment = `${mime}=${entry}`
  if (header < 0) {
    const prefix = lines.length > 0 ? [...lines, ''] : []
    return [...prefix, '[Default Applications]', assignment, ''].join('\n')
  }
  let end = lines.length
  for (let i = header + 1; i < lines.length; i++) {
    if (lines[i]!.trim().startsWith('[')) {
      end = i
      break
    }
  }
  const existing = lines.findIndex(
    (line, i) => i > header && i < end && line.split('=')[0]!.trim() === mime
  )
  if (existing >= 0) lines[existing] = assignment
  else lines.splice(header + 1, 0, assignment)
  return `${lines.join('\n')}\n`
}

/** Writes `contents` atomically unless the file already holds exactly them. True when written. */
function writeIfChanged(path: string, contents: string, mode: number): boolean {
  try {
    if (readFileSync(path, 'utf8') === contents) return false
  } catch {
    // Absent or unreadable: write it.
  }
  writeFileDurably(path, contents, { mode })
  return true
}

export type LinuxUrlSchemeRegistration = Readonly<{ desktopEntry: string; changed: boolean }>

/** Registers this app as the handler for `scheme` for the current user. Throws on a write failure. */
export function registerLinuxUrlScheme(input: {
  scheme: string
  identifier: string
  name: string
  dataDir: string
  socketPath: string
  bunPath: string
  launcher?: string
  env?: Readonly<Record<string, string | undefined>>
  home?: string
}): LinuxUrlSchemeRegistration {
  const env = input.env ?? process.env
  const home = input.home ?? homedir()
  const dataHome = env.XDG_DATA_HOME || join(home, '.local', 'share')
  const configHome = env.XDG_CONFIG_HOME || join(home, '.config')
  const entryName = `${input.identifier}.url-handler.desktop`
  const handlerPath = join(input.dataDir, 'open-url-handler.mjs')

  let changed = writeIfChanged(
    handlerPath,
    urlHandlerScript({
      socketPath: input.socketPath,
      ...(input.launcher ? { launcher: input.launcher } : {}),
    }),
    0o600
  )
  changed =
    writeIfChanged(
      join(dataHome, 'applications', entryName),
      urlHandlerDesktopEntry({
        name: input.name,
        scheme: input.scheme,
        bunPath: input.bunPath,
        handlerPath,
      }),
      0o644
    ) || changed
  let mimeapps = join(configHome, 'mimeapps.list')
  // The person's own file, often a link into their dotfiles: edit what it links to.
  if (existsSync(mimeapps)) mimeapps = realpathSync(mimeapps)
  const current = existsSync(mimeapps) ? readFileSync(mimeapps, 'utf8') : ''
  changed =
    writeIfChanged(
      mimeapps,
      withDefaultApplication(current, `x-scheme-handler/${input.scheme}`, entryName),
      0o644
    ) || changed
  return { desktopEntry: entryName, changed }
}

/** Runs `reg.exe` and returns its stdout, or undefined when it failed. Injectable for tests. */
export type RegRunner = (args: readonly string[]) => string | undefined

function runReg(args: readonly string[]): string | undefined {
  const run = spawnSync('reg', [...args], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  return run.status === 0 ? run.stdout : undefined
}

/** The `shell\open\command` default value the handler key must hold. */
function windowsUrlHandlerCommand(input: {
  bunPath: string
  configPath: string
  handlerPath: string
}): string {
  // Windows runs this in the folder of whatever opened the URL.
  const flags = isolatedBunArgs(input.configPath).map((flag) => `"${flag}"`)
  return `"${input.bunPath}" ${flags.join(' ')} "${input.handlerPath}" "%1"`
}

/**
 * Windows: registers `HKCU\Software\Classes\<scheme>` (per user, no elevation) so the browser's
 * sign-in callback runs the same forwarder, which hands it to the running app over its named pipe
 * (single-instance.ts). Electrobun declares URL schemes on macOS only. Writes only when the
 * command differs. Throws when `reg` refuses a write.
 */
export function registerWindowsUrlScheme(input: {
  scheme: string
  name: string
  dataDir: string
  socketPath: string
  bunPath: string
  launcher?: string
  reg?: RegRunner
}): Readonly<{ changed: boolean }> {
  const reg = input.reg ?? runReg
  const handlerPath = join(input.dataDir, 'open-url-handler.mjs')
  let changed = writeIfChanged(
    handlerPath,
    urlHandlerScript({
      socketPath: input.socketPath,
      ...(input.launcher ? { launcher: input.launcher } : {}),
    }),
    0o600
  )
  const configPath = join(input.dataDir, 'open-url-handler.bunfig.toml')
  changed = writeIfChanged(configPath, '', 0o600) || changed
  const key = `HKCU\\Software\\Classes\\${input.scheme}`
  const command = windowsUrlHandlerCommand({ bunPath: input.bunPath, configPath, handlerPath })
  const current = reg(['query', `${key}\\shell\\open\\command`, '/ve'])
  if (current?.includes(command) && reg(['query', key, '/v', 'URL Protocol']) !== undefined) {
    return { changed }
  }
  const writes: string[][] = [
    ['add', key, '/ve', '/d', `URL:${input.name}`, '/f'],
    ['add', key, '/v', 'URL Protocol', '/d', '', '/f'],
    ['add', `${key}\\shell\\open\\command`, '/ve', '/d', command, '/f'],
  ]
  for (const args of writes) {
    if (reg(args) === undefined) throw new Error('reg refused the URL handler')
  }
  changed = true
  return { changed }
}
