// `adea`: Adea for headless and remote machines (docs/specs/adea-cli.md).
//
// It runs this machine's durable Pi agent without a desktop session, using the desktop app's own
// pi-device, vault and auth code, and pairs the machine with the person's Adea account. Web and
// mobile drive it through the end-to-end encrypted relay; nothing here listens beyond loopback.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'

import desktopPackage from '../../../package.json'
import {
  DESKTOP_TARGET_FILE,
  parseDesktopTarget,
  resolveCloudOrigin,
  resolveShellCloudOrigin,
} from '../../../scripts/cloud-config.ts'
// Each command loads only the modules it uses (`await import` in its case below): `adea --help`
// and `adea status` start without the Pi device, the updater or the relay, which `serve` needs.
import type { CloudWorkspaceEntry } from '../dev-runtime/channel/identity'
import type { VaultKeyStore } from '../dev-runtime/vault'
import type { CliSecretStoreKind } from './secret-store'
import type { CliSyncKind } from './state'
import type { ServeHandle, startServe } from './serve'
import type { ServiceRunner } from './service'
import type { CliUpdateRun } from './update'

// A release bundle (scripts/cli.mjs) defines the planned release version, which carries the
// -dev.N suffix of a dev release; a checkout run reports the package version.
declare const ADEA_CLI_BUILD_VERSION: string | undefined
export const CLI_VERSION =
  typeof ADEA_CLI_BUILD_VERSION === 'string' ? ADEA_CLI_BUILD_VERSION : desktopPackage.version

/** Desktop features a headless host does not have. They report unavailable; nothing fails. */
export const HEADLESS_UNAVAILABLE_FEATURES = [
  'browser pane',
  'computer use',
  'native notifications',
  'window focus',
  'native updater',
] as const

/** How long `adea sessions revoke` waits for serve to sign the revoking keyring revision. */
const REVOKE_WAIT_MS = 30_000
const REVOKE_POLL_MS = 500
/** How long `adea pair` waits for serve to issue a code. */
const PAIR_WAIT_MS = 10_000
const PAIR_POLL_MS = 250
/** How often a running serve marks its lock as held (well inside SERVE_LOCK_STALE_MS). */
const SERVE_LOCK_TOUCH_MS = 30_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const USAGE = `adea ${CLI_VERSION}: ADEA Server, which runs ADEA on a headless or remote machine

Usage:
  adea login                  sign in by pasting the return link from a browser
                              (--begin prints the link as JSON; --finish reads the return
                              link on stdin: for signing in from another computer over SSH)
  adea logout                 sign out of this machine
  adea workspace list         list the workspaces this account belongs to
  adea workspace use [<id>]   serve this workspace from this machine (default: your personal one)
  adea serve [--port <n>] [--name <label>] [--listen[=lan|all]] [--advertise] [--dev-runtime]
                              run this machine's Pi agent until stopped. --listen also
                              accepts direct pairing, with no account, on this machine's
                              Tailscale address (lan: its LAN address; all: every interface).
                              --advertise lets ADEA apps on the LAN find it (mDNS); pairing
                              still needs the code adea pair shows. --dev-runtime runs
                              paired Dev work in this server without a desktop app.
  adea pair [--view]          show a one-time code another machine's ADEA pairs with
                              (--view: that machine only reads history here)
                              (needs adea serve --listen running)
  adea status [--json]        show sign-in, workspace, cloud sync and serve state
  adea run "<prompt>" [--model msel_<id>:<revision>]
                              check: run one turn on this machine's Pi agent and print the
                              reply. Sealed under the workspace content key when this Pi agent
                              opens it; otherwise a local check sealed with this machine's own
                              key. The turn is not recorded in the workspace
  adea sync on <chats|artifacts>... [--yes]
                              store an encrypted copy of these on ADEA's servers, for the
                              workspace's other machines; says what that means, and does
                              it with --yes
  adea sync off [<chats|artifacts>...]
                              stop sending these, or everything (what was sent stays)
  adea sync                   show what is synced
  adea sessions               list sessions waiting for approval, and those approved
  adea sessions approve <code> | deny <code>
  adea sessions revoke <code> take back an approved session or machine at once
  adea provider list          show the provider keys on this machine
  adea provider add [provider]  put a provider key on this machine's Pi agent (read without echo)
  adea provider rotate <id> | setup <id> | revoke <id>
  adea model list             show the models this machine's Pi agent can run Octy on
  adea model use <model>      run Octy on <model> (provider/model when two providers share it)
  adea roam [on | off]        run Pi Roam chats here for paired machines (off by default; needs
                              adea serve --listen --dev-runtime)
  adea roam key list | add <provider> | remove <provider>
  adea roam model list | use <provider>/<model>
  adea service install [--port <n>] [--name <label>] [--listen[=lan|all]] [--dev-runtime]
                              keep adea serve running in the background
  adea service start | stop | restart
                              control the installed background service
  adea service logs [--lines <n>]
                              print the service's last lines of output (default 200)
  adea service uninstall      stop and remove the background service
  adea update [--check] [--channel stable|daily]
                              install the newest signed release of ADEA Server
  adea dev <subcommand>       control a running Adea (Dev) desktop instance (status, pull,
                              restart, logs, focus, screenshot, runtime, ui, mcp)
  adea --version

Options:
  --secret-store keychain|file   where secrets are kept (default: keychain, remembered once chosen)

Environment:
  ADEA_DATA_DIR          state directory (default: per-user data directory)
  ADEA_SECRET_STORE      same as --secret-store
  ADEA_CLOUD_ORIGIN      the ADEA cloud origin
`

export type CliIo = Readonly<{
  out: (line: string) => void
  err: (line: string) => void
  readLine: (question: string) => Promise<string | null>
  /** Reads a secret without echoing it (a terminal), or from piped input; null when there is none. */
  readSecret: (question: string) => Promise<string | null>
  environment: Record<string, string | undefined>
  /** Where the running entry lives; a packaged install keeps its target record and bundle here. */
  entryDir: string
  /** Seams for tests. */
  openStore?: (kind: CliSecretStoreKind, dataDir: string) => VaultKeyStore
  fetchImpl?: typeof fetch
  serve?: typeof startServe
  serviceRunner?: ServiceRunner
  selfCommand?: () => string[]
  home?: string
  platform?: NodeJS.Platform
  arch?: string
  updateRun?: CliUpdateRun
  updateKeys?: Readonly<Record<string, string>>
  waitForStop?: (handle: ServeHandle) => Promise<void>
  /** Moves a foreground serve out of the folder it was started in, before it starts anything. */
  leaveStartFolder?: () => void
  sleep?: (ms: number) => Promise<void>
}>

type Parsed = { positionals: string[]; flags: Map<string, string | true> }

const VALUE_FLAGS = new Set(['secret-store', 'port', 'name', 'channel', 'model', 'lines'])
/** Flags that take a value only inline (`--listen=lan`); alone they are on. */
const OPTIONAL_VALUE_FLAGS = new Set(['listen'])

/**
 * The options and the most words each command takes after its name. Anything else is a usage
 * error, so a mistyped `--prot 4000` or a stray word is refused rather than silently ignored.
 * `--secret-store` is accepted everywhere.
 */
const COMMAND_SHAPES: Readonly<
  Record<string, Readonly<{ flags?: readonly string[]; words: number }>>
> = {
  login: { flags: ['begin', 'finish'], words: 0 },
  logout: { words: 0 },
  workspace: { words: 2 },
  sync: { flags: ['yes'], words: 3 },
  serve: { flags: ['port', 'name', 'listen', 'advertise', 'dev-runtime'], words: 0 },
  pair: { flags: ['view'], words: 0 },
  status: { flags: ['json'], words: 0 },
  sessions: { words: 2 },
  provider: { words: 2 },
  model: { words: 2 },
  roam: { words: 3 },
  run: { flags: ['model'], words: Number.POSITIVE_INFINITY },
  service: { flags: ['port', 'name', 'listen', 'lines', 'dev-runtime'], words: 1 },
  update: { flags: ['check', 'channel'], words: 0 },
}

function checkCommandShape(command: string, words: readonly string[], parsed: Parsed): void {
  const shape = COMMAND_SHAPES[command]
  if (!shape) return
  for (const flag of parsed.flags.keys())
    if (flag !== 'secret-store' && !shape.flags?.includes(flag))
      throw new UsageError(`adea ${command} has no --${flag} option`)
  if (words.length > shape.words)
    throw new UsageError(`adea ${command}: unexpected "${words[shape.words]}"`)
}

export function parseArguments(argv: readonly string[]): Parsed {
  const positionals: string[] = []
  const flags = new Map<string, string | true>()
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!
    if (argument === '-v') flags.set('version', true)
    else if (argument === '-h') flags.set('help', true)
    else if (argument.startsWith('--')) {
      const separator = argument.indexOf('=', 2)
      const name = separator < 0 ? argument.slice(2) : argument.slice(2, separator)
      const inline = separator < 0 ? undefined : argument.slice(separator + 1)
      if (name === '') throw new UsageError('-- is not an option')
      if (OPTIONAL_VALUE_FLAGS.has(name)) flags.set(name, inline ?? true)
      else if (VALUE_FLAGS.has(name)) {
        const value = inline ?? argv[index + 1]
        if (value === undefined || (inline === undefined && value.startsWith('--')))
          throw new UsageError(`--${name} needs a value`)
        if (inline === undefined) index += 1
        flags.set(name, value)
      } else if (inline !== undefined) throw new UsageError(`--${name} takes no value`)
      else flags.set(name, true)
    } else if (argument.length > 1 && argument.startsWith('-'))
      throw new UsageError(`unknown option ${argument}`)
    else positionals.push(argument)
  }
  return { positionals, flags }
}

const SYNC_NOTHING = 'nothing (adea sync on <chats|artifacts>...)'

/** What turning sync on means, said before anything is sent; the desktop app asks the same. */
function syncNotice(kinds: readonly CliSyncKind[]): string {
  const copyOf = { chats: 'your Octy chats', artifacts: 'every file in ~/Adea/Artifacts' }
  return [
    `An encrypted copy of ${kinds.map((kind) => copyOf[kind]).join(' and ')} will be stored on ADEA's servers, so your other devices can open it.`,
    "ADEA can't open the copy. Only devices approved in this workspace can. ADEA can see its size, when it changed and which device sent it.",
    'If you lose every approved device and your recovery code, nobody can open it.',
  ].join('\n')
}

class UsageError extends Error {}

/** `--listen`'s scope, or undefined when it is not given. */
function listenOption(flags: Parsed['flags']): 'tailscale' | 'lan' | 'all' | undefined {
  const value = flags.get('listen')
  if (value === undefined) return undefined
  if (value === true || value === 'tailscale') return 'tailscale'
  if (value === 'lan' || value === 'all') return value
  throw new UsageError('--listen takes no value, or =lan or =all')
}

/** `--port`, or undefined: serve then prefers 3210 and takes another loopback port when it is busy. */
function portOption(flags: Parsed['flags']): number | undefined {
  const portFlag = flags.get('port')
  if (portFlag === undefined) return undefined
  const port = typeof portFlag === 'string' ? Number(portFlag) : Number.NaN
  if (!Number.isInteger(port) || port < 1024 || port > 65_535)
    throw new UsageError('--port must be a port from 1024 to 65535')
  return port
}

/**
 * The cloud origin: a packaged install's recorded target (which `ADEA_CLOUD_ORIGIN` may only
 * restate), or for a repo run the development rule (loopback unless hosted is allowed).
 */
export function resolveCliCloudOrigin(
  entryDir: string,
  environment: Record<string, string | undefined>
): { cloudOrigin: string; release: boolean } {
  const targetPath = join(entryDir, DESKTOP_TARGET_FILE)
  if (existsSync(targetPath)) {
    const target = parseDesktopTarget(readFileSync(targetPath, 'utf8'))
    return {
      cloudOrigin: resolveShellCloudOrigin(target, {
        explicit: environment.ADEA_CLOUD_ORIGIN || undefined,
        allowHosted: environment.ADEA_ALLOW_HOSTED_CLOUD,
      }),
      release: target.mode === 'release',
    }
  }
  return {
    cloudOrigin: resolveCloudOrigin({
      explicit: environment.ADEA_CLOUD_ORIGIN || undefined,
      release: false,
      allowHosted: environment.ADEA_ALLOW_HOSTED_CLOUD,
    }),
    release: false,
  }
}

export function waitForSignal(
  handle: ServeHandle,
  onSignal: (signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: () => void) => void = (
    signal,
    listener
  ) => {
    process.once(signal, listener)
  }
): Promise<void> {
  return new Promise((resolve) => {
    let stopping = false
    let requestedStop: ReturnType<typeof setInterval> | undefined
    const stop = () => {
      if (stopping) return
      stopping = true
      if (requestedStop) clearInterval(requestedStop)
      void Promise.resolve()
        .then(() => handle.stop())
        .then(
          () => resolve(),
          () => resolve()
        )
    }
    if (handle.stopRequested)
      requestedStop = setInterval(() => {
        if (handle.stopRequested?.()) stop()
      }, 250)
    onSignal('SIGINT', stop)
    onSignal('SIGTERM', stop)
    // Closing the terminal a foreground serve runs in: stop cleanly, so its status and lock say so.
    if (process.platform !== 'win32') onSignal('SIGHUP', stop)
  })
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  // `adea dev ...` talks to a running local Adea (Dev) control socket and has its own flags
  // (`--wait`, `--no-restart`, `--socket`, `--lines`, etc.), so route it before headless arg parsing.
  if (argv[0] === 'dev') {
    const { runDevControlCli } = await import('./dev-control')
    return await runDevControlCli(argv.slice(1), {
      out: io.out,
      err: io.err,
      environment: io.environment,
    })
  }
  let secretStoreError: (abstract new (...args: never[]) => Error) | undefined
  let parsed: Parsed
  try {
    parsed = parseArguments(argv)
  } catch (error) {
    io.err((error as Error).message)
    io.err(USAGE)
    return 2
  }
  const { positionals, flags } = parsed
  const [command, ...rest] = positionals
  if (flags.has('version') || command === 'version') {
    io.out(CLI_VERSION)
    return 0
  }
  if (flags.has('help') || command === undefined || command === 'help') {
    io.out(USAGE)
    return command === undefined && !flags.has('help') ? 2 : 0
  }

  try {
    checkCommandShape(command, rest, parsed)
  } catch (error) {
    io.err((error as Error).message)
    io.err(USAGE)
    return 2
  }

  const { cliDataDir, readCliConfig, writeCliConfig } = await import('./state')
  const dataDir = resolvePath(cliDataDir(io.environment))
  try {
    // Windows has no mode bits: a data directory made outside the user profile would inherit
    // grants to every user. One this CLI makes gets an owner-only access list, and one that
    // exists already must have one, or every command stops here and says how to fix it.
    if (process.platform === 'win32') {
      const { windowsOwnerAcl } = await import('../windows-owner-acl')
      windowsOwnerAcl().ensureDirectory(dataDir)
    }
    const config = readCliConfig(dataDir)
    const { CliSecretStoreError, openCliSecretStore, parseSecretStoreKind } =
      await import('./secret-store')
    secretStoreError = CliSecretStoreError
    const flagStore = flags.get('secret-store')
    const chosen =
      parseSecretStoreKind(typeof flagStore === 'string' ? flagStore : undefined) ??
      parseSecretStoreKind(io.environment.ADEA_SECRET_STORE)
    const storeKind: CliSecretStoreKind = chosen ?? config.secretStore ?? 'keychain'
    const openStore = () => {
      const store = (io.openStore ?? ((kind, dir) => openCliSecretStore({ kind, dataDir: dir })))(
        storeKind,
        dataDir
      )
      // The operator's explicit choice is remembered so a service unit uses the same store.
      if (chosen && chosen !== config.secretStore)
        writeCliConfig(dataDir, { ...readCliConfig(dataDir), secretStore: chosen })
      return store
    }
    const origin = () => resolveCliCloudOrigin(io.entryDir, io.environment)

    switch (command) {
      case 'login': {
        const {
          beginCliSignIn,
          createCliSessionBroker,
          resumeCliSignIn,
          saveSignInAttempt,
          takeSignInAttempt,
        } = await import('./sign-in')
        const store = openStore()
        const { cloudOrigin } = origin()
        if (flags.has('begin') && flags.has('finish'))
          throw new UsageError('adea login takes --begin or --finish, not both')
        // In two steps, for Adea on another computer that signs this one in over SSH: --begin
        // prints the link as JSON and keeps the attempt; --finish reads the return link on stdin.
        if (flags.has('begin')) {
          const signIn = await beginCliSignIn({ cloudOrigin, store })
          saveSignInAttempt(dataDir, signIn.attempt)
          io.out(JSON.stringify({ authorizeUrl: signIn.authorizeUrl }))
          return 0
        }
        if (flags.has('finish')) {
          const attempt = takeSignInAttempt(dataDir)
          if (!attempt) {
            io.err('no sign-in is waiting: run adea login --begin first')
            return 1
          }
          const pasted = await io.readLine('')
          if (!pasted) {
            io.err('sign-in cancelled')
            return 1
          }
          try {
            await resumeCliSignIn(attempt, {
              cloudOrigin,
              store,
              broker: createCliSessionBroker(cloudOrigin, io.fetchImpl),
            }).complete(pasted)
          } catch (error) {
            io.err(`sign-in failed: ${(error as Error).message}`)
            return 1
          }
          io.out(`Signed in. Store: ${storeKind}.`)
          return 0
        }
        const signIn = await beginCliSignIn({
          cloudOrigin,
          store,
          broker: createCliSessionBroker(cloudOrigin, io.fetchImpl),
        })
        io.out('Open this link in a browser on any device and sign in:')
        io.out('')
        io.out(`  ${signIn.authorizeUrl}`)
        io.out('')
        io.out('When the page shows the return link, copy it and paste it here.')
        const pasted = await io.readLine('Return link: ')
        if (!pasted) {
          io.err('sign-in cancelled')
          return 1
        }
        try {
          await signIn.complete(pasted)
        } catch (error) {
          io.err(`sign-in failed: ${(error as Error).message}`)
          return 1
        }
        io.out(`Signed in. Store: ${storeKind}.`)
        if (!readCliConfig(dataDir).workspaceId)
          io.out('Next: adea workspace use (your personal workspace), or adea workspace list.')
        return 0
      }
      case 'logout': {
        const { createCliSessionBroker, signOutCli } = await import('./sign-in')
        const { cloudOrigin } = origin()
        const result = await signOutCli({
          cloudOrigin,
          store: openStore(),
          broker: createCliSessionBroker(cloudOrigin, io.fetchImpl),
        })
        io.out(result === 'signed_out' ? 'Signed out.' : 'Not signed in.')
        return 0
      }
      case 'workspace': {
        const [action, id] = rest
        if (action !== 'list' && action !== 'use')
          throw new UsageError('adea workspace list|use [<id>]')
        if (action === 'use' && id !== undefined && !UUID.test(id))
          throw new UsageError('adea workspace use <id> needs a workspace id')
        const [{ CLI_SHELL_ORIGIN, liveCliSession }, { createCloudIdentityVerifier }] =
          await Promise.all([import('./sign-in'), import('../dev-runtime/channel/identity')])
        const store = openStore()
        const session = liveCliSession(store)
        if (!session) {
          io.err('not signed in: run adea login')
          return 1
        }
        const verifier = createCloudIdentityVerifier({
          cloudOrigin: origin().cloudOrigin,
          shellOrigin: CLI_SHELL_ORIGIN,
          fetchImpl: io.fetchImpl,
        })
        let listed: readonly CloudWorkspaceEntry[]
        try {
          listed = verifier.listWorkspaces
            ? await verifier.listWorkspaces({ session })
            : (await verifier.verifySession({ session })).map((workspaceId) => ({
                id: workspaceId,
              }))
        } catch (error) {
          io.err(`could not list workspaces: ${(error as Error).message}`)
          return 1
        }
        if (action === 'list') {
          const current = readCliConfig(dataDir).workspaceId
          // The name is the member's own text: control characters never reach the terminal.
          for (const workspace of listed) {
            const name = workspace.name?.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
            io.out(
              `${workspace.id === current ? '*' : ' '} ${workspace.id}${name ? `  ${name}` : ''}${workspace.personal ? '  (personal)' : ''}`
            )
          }
          if (listed.length === 0) io.out('This account belongs to no workspace yet.')
          return 0
        }
        // No id: the account's personal workspace, where its other machines already are.
        const target =
          id === undefined
            ? listed.find((workspace) => workspace.personal)
            : listed.find((workspace) => workspace.id === id)
        if (!target) {
          io.err(
            id === undefined
              ? 'this account has no personal workspace here: pick one from adea workspace list'
              : 'this account is not a member of that workspace'
          )
          return 1
        }
        writeCliConfig(dataDir, { ...readCliConfig(dataDir), workspaceId: target.id })
        const label = target.name?.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
        io.out(
          `This machine will serve workspace ${target.id}${label ? ` (${label})` : ''}. Start it with adea serve.`
        )
        return 0
      }
      case 'sync': {
        const [action, ...named] = rest
        const current = readCliConfig(dataDir)
        const on = current.sync ?? []
        if (action === undefined) {
          io.out(on.length > 0 ? on.join(', ') : SYNC_NOTHING)
          return 0
        }
        const { CLI_SYNC_KINDS } = await import('./state')
        const kinds = CLI_SYNC_KINDS.filter((kind) => named.includes(kind))
        if (
          (action !== 'on' && action !== 'off') ||
          named.some((name) => !CLI_SYNC_KINDS.some((kind) => kind === name)) ||
          (action === 'on' && kinds.length === 0)
        )
          throw new UsageError('adea sync on <chats|artifacts>... | off [<kind>...]')
        const { sync: _replaced, ...kept } = current
        const save = (next: readonly (typeof CLI_SYNC_KINDS)[number][]) =>
          writeCliConfig(dataDir, { ...kept, ...(next.length > 0 ? { sync: next } : {}) })
        if (action === 'off') {
          const left = kinds.length > 0 ? on.filter((kind) => !kinds.includes(kind)) : []
          save(left)
          io.out(
            `This machine now syncs ${left.length > 0 ? left.join(', ') : 'nothing'}. What it already sent stays, encrypted, on ADEA's servers. Files on this machine are not touched.`
          )
          return 0
        }
        if (!flags.has('yes')) {
          io.out(syncNotice(kinds))
          io.out(`To turn it on: adea sync on ${kinds.join(' ')} --yes`)
          return 1
        }
        save(CLI_SYNC_KINDS.filter((kind) => on.includes(kind) || kinds.includes(kind)))
        io.out(
          `This machine will sync ${(readCliConfig(dataDir).sync ?? []).join(', ')}. A running adea serve picks it up on its next check.`
        )
        return 0
      }
      case 'serve': {
        const [{ acquireServeLock }, { resolvePiHostBundle }] = await Promise.all([
          import('./state'),
          import('../pi-device'),
        ])
        const store = openStore()
        const { cloudOrigin, release } = origin()
        const port = portOption(flags)
        const listen = listenOption(flags)
        const advertise = flags.get('advertise') === true
        const headlessDev = flags.has('dev-runtime')
        if (headlessDev && !listen) throw new UsageError('--dev-runtime needs --listen')
        if (advertise && listen !== 'lan' && listen !== 'all')
          throw new UsageError('--advertise needs --listen=lan or --listen=all')
        // One serve per data directory: a second one (the service and a manual run) would pair and
        // relay the same machine twice.
        const lock = acquireServeLock(dataDir)
        if ('heldBy' in lock) {
          io.err(`adea serve is already running (pid ${lock.heldBy})`)
          return 1
        }
        const packagedBundle = join(io.entryDir, 'pi-host', 'pi-host.js')
        // A packaged install ships its Bun next to the entry (lib/bun); the Pi host runs on it.
        const packagedRuntime = join(
          io.entryDir,
          (io.platform ?? process.platform) === 'win32' ? 'bun.exe' : 'bun'
        )
        const { startServe, stampServeLine } = await import('./serve')
        const bundle = resolvePiHostBundle(
          io.environment,
          existsSync(packagedBundle) ? packagedBundle : undefined,
          release
        )
        let handle: ServeHandle
        try {
          const devRuntime = headlessDev ? await import('./dev-runtime') : undefined
          io.leaveStartFolder?.()
          handle = (io.serve ?? startServe)({
            dataDir,
            cloudOrigin,
            store,
            bundle: bundle && { ...bundle, path: resolvePath(bundle.path) },
            softwareVersion: CLI_VERSION,
            port,
            ...(existsSync(packagedRuntime) ? { runtime: packagedRuntime } : {}),
            displayName:
              typeof flags.get('name') === 'string' ? (flags.get('name') as string) : undefined,
            // Stamped here too: this writer, not serve's default, is the one a service's log gets.
            log: (line) => io.err(stampServeLine(line)),
            fetchImpl: io.fetchImpl,
            ...(listen ? { listen } : {}),
            ...(advertise ? { advertise } : {}),
            ...(devRuntime
              ? {
                  startDevRuntime: (log) =>
                    devRuntime.startHeadlessDevRuntime({
                      cloudOrigin,
                      credentialStore: store,
                      entryDir: io.entryDir,
                      env: io.environment,
                      log,
                      serveDataDir: dataDir,
                    }),
                }
              : {}),
          })
        } catch (error) {
          lock.release()
          io.err(`adea serve: ${(error as Error).message}`)
          return 1
        }
        const touch = setInterval(() => lock.touch(), SERVE_LOCK_TOUCH_MS)
        try {
          await (io.waitForStop ?? waitForSignal)(handle)
        } finally {
          clearInterval(touch)
          lock.release()
        }
        return 0
      }
      case 'status': {
        const [{ processAlive, readRelayApprovals, readServeStatus }, { liveCliSession }] =
          await Promise.all([import('./state'), import('./sign-in')])
        const current = readCliConfig(dataDir)
        let signedIn: string
        try {
          const session = liveCliSession(openStore())
          signedIn = session ? `yes (until ${session.expiresAt})` : 'no'
        } catch (error) {
          signedIn = `unknown (${(error as Error).message})`
        }
        const serve = readServeStatus(dataDir)
        const running = serve && serve.status !== 'stopped' && processAlive(serve.pid)
        const serving = running
          ? `${serve.status}${serve.reason ? ` (${serve.reason})` : ''}${serve.relayAdmission === 'update_required' ? ' for this machine only (relay requires adea update)' : serve.relayAdmission === 'revoked' ? ' for this machine only (revoked from the workspace)' : ''} (pid ${serve.pid}, Pi host on 127.0.0.1:${serve.hostPort})`
          : 'not running'
        const pending = readRelayApprovals(dataDir).pending.length
        if (flags.has('json')) {
          io.out(
            JSON.stringify({
              version: CLI_VERSION,
              dataDir,
              secretStore: storeKind,
              signedIn,
              workspaceId: current.workspaceId ?? null,
              sync: current.sync ?? [],
              serve: serving,
              ...(running && serve.devRuntime ? { devRuntime: serve.devRuntime } : {}),
              ...(running && serve.roam ? { roam: serve.roam } : {}),
              pendingSessions: pending,
              unavailable: HEADLESS_UNAVAILABLE_FEATURES,
            })
          )
          return 0
        }
        io.out(`adea ${CLI_VERSION}`)
        io.out(`data directory:  ${dataDir}`)
        io.out(`secret store:    ${storeKind}`)
        io.out(`signed in:       ${signedIn}`)
        io.out(`workspace:       ${current.workspaceId ?? 'none (adea workspace use <id>)'}`)
        io.out(`cloud sync:      ${current.sync?.join(', ') ?? SYNC_NOTHING}`)
        io.out(`serve:           ${serving}`)
        if (running && serve.devRuntime) io.out(`dev runtime:     ${serve.devRuntime}`)
        if (running && serve.roam) io.out(`pi roam:         ${serve.roam}`)
        io.out(`waiting sessions: ${pending}`)
        io.out(`unavailable here: ${HEADLESS_UNAVAILABLE_FEATURES.join(', ')}`)
        return 0
      }
      case 'run': {
        const prompt = rest.join(' ').trim()
        if (!prompt) throw new UsageError('adea run "<prompt>" [--model msel_<id>:<revision>]')
        const { openRunDeviceSession, parseRunModel, runLeadTurnOnce, RunError } =
          await import('./run')
        const modelFlag = flags.get('model')
        let model: ReturnType<typeof parseRunModel> | undefined
        try {
          model = typeof modelFlag === 'string' ? parseRunModel(modelFlag) : undefined
        } catch {
          throw new UsageError('--model takes a model selection: msel_<32 hex>:<revision>')
        }
        const { processAlive, readServeStatus } = await import('./state')
        const serve = readServeStatus(dataDir)
        if (!serve || serve.status === 'stopped' || !processAlive(serve.pid)) {
          io.err('adea serve is not running: start it, then run the check again')
          return 1
        }
        if (!serve.hostWorkspaceId) {
          io.err(
            'adea serve has not started a Pi host yet (or predates adea run): restart it, then run the check again'
          )
          return 1
        }
        try {
          const session = await openRunDeviceSession({
            dataDir,
            store: openStore(),
            hostOrigin: `http://127.0.0.1:${serve.hostPort}`,
            hostWorkspaceId: serve.hostWorkspaceId,
            ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
          })
          io.err(
            session.contentMode === 'workspace'
              ? 'adea run: the prompt is sealed under the workspace content key; the turn is not recorded in the workspace.'
              : 'adea run is a local check: the prompt is sealed with this machine’s own key and the turn is not recorded in the workspace.'
          )
          const outcome = await runLeadTurnOnce({
            session,
            prompt,
            ...(model ? { model } : {}),
            ...(io.sleep ? { sleep: io.sleep } : {}),
          })
          if (outcome.state === 'completed') {
            io.out(outcome.reply)
            return 0
          }
          io.err(`the turn stopped: ${outcome.code}`)
          return 1
        } catch (error) {
          if (!(error instanceof RunError)) throw error
          io.err(`adea run could not start: ${error.code}`)
          return 1
        }
      }
      case 'pair': {
        const [
          {
            processAlive,
            readServeStatus,
            requestDirectPairCode,
            takeDirectPairCode,
            withdrawDirectPairRequest,
          },
          { formatDirectPairInvite },
        ] = await Promise.all([
          import('./state'),
          import('../../../../../packages/types/src/direct-pair'),
        ])
        const serve = readServeStatus(dataDir)
        if (
          !serve ||
          serve.status === 'stopped' ||
          !processAlive(serve.pid) ||
          !serve.listening?.length
        ) {
          io.err('adea pair needs adea serve --listen running on this machine')
          return 1
        }
        const requestId = requestDirectPairCode(dataDir, Date.now, {
          access: flags.has('view') ? 'view' : 'full',
          direction: 'it-controls-this',
        })
        const sleep = io.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
        for (let waited = 0; waited <= PAIR_WAIT_MS; waited += PAIR_POLL_MS) {
          const issued = takeDirectPairCode(dataDir, requestId)
          if (issued) {
            io.out(`Pairing code: ${issued.code}`)
            io.out(`Addresses:    ${issued.routes.join(', ')}`)
            io.out(
              `Valid until ${issued.expiresAt}, for one session. In ADEA, choose Add machine, then Direct pair, and paste:`
            )
            io.out(formatDirectPairInvite({ code: issued.code, addresses: issued.routes }))
            return 0
          }
          await sleep(PAIR_POLL_MS)
        }
        withdrawDirectPairRequest(dataDir, requestId)
        io.err(
          'adea serve did not issue a code. Check the serve log. When serving an account workspace, start serve with --dev-runtime for direct Dev pairing.'
        )
        return 1
      }
      case 'sessions': {
        const [action, code] = rest
        const {
          decideRelaySession,
          processAlive,
          readApprovedRelaySessions,
          readRelayApprovals,
          readServeStatus,
          requestRelayRevocation,
        } = await import('./state')
        if (action === undefined) {
          const { pending } = readRelayApprovals(dataDir)
          if (pending.length === 0) io.out('No session is waiting for approval.')
          for (const entry of pending)
            io.out(
              `${entry.sessionFingerprint}  "${entry.label}"  (this machine shows ${entry.deviceFingerprint}, asked ${entry.requestedAt})`
            )
          const approved = readApprovedRelaySessions(dataDir).filter((entry) => !entry.revokedAt)
          if (approved.length > 0) io.out('Approved (adea sessions revoke <code>):')
          for (const entry of approved)
            io.out(
              `${entry.fingerprint}  ${entry.kind === 'device' ? 'machine' : 'session'}, ${entry.access === 'commands' ? 'runs work' : entry.access === 'own' ? 'runs work on their own machines' : 'reads history'}, approved ${entry.approvedAt}`
            )
          return 0
        }
        if (action === 'revoke') {
          if (!code) throw new UsageError('adea sessions revoke <code>')
          if (!requestRelayRevocation(dataDir, code)) {
            io.err('no approved session has that code (adea sessions lists them)')
            return 1
          }
          const serve = readServeStatus(dataDir)
          if (!serve || serve.status === 'stopped' || !processAlive(serve.pid)) {
            io.out(
              'Revocation recorded. adea serve is not running: start it to revoke the key; until then the key keeps the access it had.'
            )
            return 1
          }
          // serve revokes it on its next approval round, a few seconds away.
          const sleep =
            io.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
          for (let waited = 0; waited <= REVOKE_WAIT_MS; waited += REVOKE_POLL_MS) {
            const entry = readApprovedRelaySessions(dataDir).find(
              (listed) => listed.fingerprint === code
            )
            if (entry?.revokedAt) {
              io.out(`Revoked ${code}. It can no longer reach this workspace's machines.`)
              return 0
            }
            await sleep(REVOKE_POLL_MS)
          }
          io.err(
            `adea serve has not revoked ${code} yet; it keeps retrying (see its log). adea sessions shows when it is done.`
          )
          return 1
        }
        if ((action !== 'approve' && action !== 'deny') || !code)
          throw new UsageError('adea sessions approve|deny|revoke <code>')
        if (!decideRelaySession(dataDir, code, action)) {
          io.err('no waiting session has that code')
          return 1
        }
        io.out(action === 'approve' ? 'Approved.' : 'Denied.')
        return 0
      }
      case 'provider': {
        const { runProviderCommand } = await import('./provider')
        const store = openStore()
        const { cloudOrigin } = origin()
        return await runProviderCommand({
          args: rest,
          dataDir,
          cloudOrigin,
          store,
          softwareVersion: CLI_VERSION,
          out: io.out,
          err: io.err,
          readSecret: io.readSecret,
          fetchImpl: io.fetchImpl,
        })
      }
      case 'roam': {
        const { runRoamCommand } = await import('./roam-command')
        return await runRoamCommand({
          args: rest,
          dataDir,
          store: openStore,
          out: io.out,
          err: io.err,
          readSecret: io.readSecret,
        })
      }
      case 'model': {
        const { openHostModelConnections, runModelCommand } = await import('./model')
        return await runModelCommand({
          args: rest,
          out: io.out,
          err: io.err,
          client: () =>
            openHostModelConnections({
              dataDir,
              store: openStore(),
              ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
            }),
        })
      }
      case 'service': {
        const [action] = rest
        const actions = ['install', 'uninstall', 'start', 'stop', 'restart', 'logs'] as const
        if (!actions.includes(action as (typeof actions)[number]))
          throw new UsageError('adea service install|uninstall|start|stop|restart|logs')
        const port = portOption(flags)
        const name = flags.get('name')
        const listen = listenOption(flags)
        const headlessDev = flags.has('dev-runtime')
        if (
          action !== 'install' &&
          (port !== undefined || name !== undefined || listen || headlessDev)
        )
          throw new UsageError(
            '--port, --name, --listen and --dev-runtime go with adea service install'
          )
        if (headlessDev && !listen) throw new UsageError('--dev-runtime needs --listen')
        if (action !== 'logs' && flags.has('lines'))
          throw new UsageError('--lines goes with adea service logs')
        const {
          controlService,
          installService,
          selfCommand,
          serviceLogs,
          servicePlan,
          uninstallService,
          windowsTaskUser,
        } = await import('./service')
        const platform = io.platform ?? process.platform
        const plan = servicePlan({
          platform,
          command: [
            ...(io.selfCommand ?? selfCommand)(),
            'serve',
            ...(port === undefined ? [] : ['--port', String(port)]),
            ...(typeof name === 'string' ? ['--name', name] : []),
            // A directly paired machine: the service accepts pairing as `adea serve --listen` does.
            ...(listen === undefined
              ? []
              : [listen === 'tailscale' ? '--listen' : `--listen=${listen}`]),
            ...(headlessDev ? ['--dev-runtime'] : []),
          ],
          dataDir,
          home: io.home,
          user: io.environment.USER,
          ...(action === 'install' && platform === 'win32'
            ? { windowsUser: windowsTaskUser(io.environment.SystemRoot, io.serviceRunner) }
            : {}),
          ...(io.environment.SystemRoot ? { systemRoot: io.environment.SystemRoot } : {}),
        })
        if (action === 'logs') {
          const linesFlag = flags.get('lines')
          const count = linesFlag === undefined ? 200 : Number(linesFlag)
          if (!Number.isInteger(count) || count < 1 || count > 5000)
            throw new UsageError('--lines must be a number from 1 to 5000')
          const result = serviceLogs(plan, count)
          for (const line of result.lines) (result.ok ? io.out : io.err)(line)
          return result.ok ? 0 : 1
        }
        if (action === 'start' || action === 'stop' || action === 'restart') {
          const result = await controlService(plan, action, io.serviceRunner)
          for (const line of result.lines) (result.ok ? io.out : io.err)(line)
          return result.ok ? 0 : 1
        }
        if (action === 'install') {
          // The service runs without a terminal: it must find a store that answers on its own.
          openStore()
          if (!readCliConfig(dataDir).workspaceId)
            io.err(
              'note: no workspace is chosen yet; the service idles until adea workspace use <id>'
            )
        }
        const result =
          action === 'install'
            ? await installService(plan, io.serviceRunner)
            : await uninstallService(plan, io.serviceRunner)
        for (const line of result.lines) (result.ok ? io.out : io.err)(line)
        return result.ok ? 0 : 1
      }
      case 'update': {
        if (rest.length > 0) throw new UsageError('adea update [--check] [--channel <channel>]')
        const [
          {
            cliPlatform,
            defaultUpdateChannel,
            locateCliInstall,
            parseCliUpdateChannel,
            UnpublishedChannelError,
            updateCli,
          },
          { servicePlan },
        ] = await Promise.all([import('./update'), import('./service')])
        const flagChannel = flags.get('channel')
        let chosenChannel
        try {
          chosenChannel = parseCliUpdateChannel(
            typeof flagChannel === 'string' ? flagChannel : undefined
          )
        } catch (error) {
          throw new UsageError((error as Error).message)
        }
        const pickedChannel = chosenChannel ?? readCliConfig(dataDir).updateChannel
        let channel = pickedChannel ?? defaultUpdateChannel(CLI_VERSION)
        const platform = cliPlatform(io.platform ?? process.platform, io.arch ?? process.arch)
        if (!platform) {
          io.err('no ADEA Server release is published for this platform')
          return 1
        }
        const install = locateCliInstall(io.entryDir, {
          platform,
          environment: io.environment,
          home: io.home,
        })
        const check = flags.has('check')
        const update = () => {
          io.out(`Checking the ${channel} channel...`)
          return updateCli({
            currentVersion: CLI_VERSION,
            channel,
            platform,
            install,
            check,
            environment: io.environment,
            dataDir,
            ...(io.home ? { home: io.home } : {}),
            ...(io.updateKeys ? { keys: io.updateKeys } : {}),
            ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
            ...(io.updateRun ? { run: io.updateRun } : {}),
          })
        }
        const result = await update().catch((error: unknown) => {
          // Before the first Stable, an install nobody chose a channel for came from Daily (the
          // install scripts do the same), so it keeps following Daily until a Stable exists. A
          // channel asked for by name is never swapped for another, and nothing is remembered.
          if (pickedChannel || channel !== 'stable' || !(error instanceof UnpublishedChannelError))
            throw error
          io.out('There is no Stable release yet, so this follows the newest Daily.')
          channel = 'daily'
          return update()
        })
        // The chosen channel is remembered once a signed release on it was found.
        if (chosenChannel && chosenChannel !== readCliConfig(dataDir).updateChannel)
          writeCliConfig(dataDir, { ...readCliConfig(dataDir), updateChannel: chosenChannel })
        if (result.status === 'current') {
          io.out(`adea ${CLI_VERSION} is the newest ${channel} release.`)
          return 0
        }
        if (result.status === 'available') {
          io.out(`adea ${result.version} is available (this is ${CLI_VERSION}). Run adea update.`)
          return 0
        }
        io.out(`Updated adea ${result.from} to ${result.version}.`)
        if (!result.linked)
          io.err(
            `note: ${result.link} was not made by the installer and still runs the old release; ` +
              `the new one is ${result.launcher}`
          )
        const service = servicePlan({
          platform: io.platform ?? process.platform,
          command: ['adea', 'serve'],
          dataDir,
          home: io.home,
          user: io.environment.USER,
        })
        if (existsSync(service.path))
          io.out(
            `The background service still runs ${result.from}. Run adea service install to move it to ${result.version}.`
          )
        return 0
      }
      default:
        throw new UsageError(`unknown command "${command}"`)
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(error.message)
      io.err(USAGE)
      return 2
    }
    if (secretStoreError && error instanceof secretStoreError) {
      io.err(error.message)
      return 1
    }
    io.err((error as Error).message)
    return 1
  }
}

/** Reads a line from a terminal with echo off, or the first line of piped standard input. */
export async function readSecretFromTerminal(question: string): Promise<string | null> {
  const stdin = process.stdin
  if (!stdin.isTTY) {
    // Only the first line: a pipe that stays open after it (a script feeding more) never hangs.
    const reader = Bun.stdin.stream().getReader()
    const decoder = new TextDecoder()
    let text = ''
    try {
      for (;;) {
        const newline = text.search(/\r?\n/)
        if (newline !== -1) {
          text = text.slice(0, newline)
          break
        }
        const chunk = await reader.read()
        if (chunk.done) break
        text += decoder.decode(chunk.value, { stream: true })
      }
    } finally {
      void reader.cancel().catch(() => undefined)
    }
    return text === '' ? null : text
  }
  process.stderr.write(question)
  return await new Promise<string | null>((resolve) => {
    let value = ''
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    // A signal while the key is typed must not leave the terminal without echo.
    const signals = ['SIGTERM', 'SIGHUP'] as const
    const interrupted = (signal: (typeof signals)[number]) => {
      stdin.setRawMode(false)
      process.stderr.write('\n')
      process.exit(signal === 'SIGTERM' ? 143 : 129)
    }
    for (const signal of signals) process.once(signal, interrupted)
    const finish = (result: string | null) => {
      for (const signal of signals) process.off(signal, interrupted)
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      process.stderr.write('\n')
      resolve(result)
    }
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish(value)
        if (char === '\u0003' || char === '\u0004') return finish(null)
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1)
        else value += char
      }
    }
    stdin.on('data', onData)
  })
}

if (import.meta.main) {
  // A last resort for a long-running serve: Bun ends the process on an unhandled rejection, which
  // would take the Pi host and the relay down with one failed background step.
  process.on('unhandledRejection', (error) => {
    console.error(`adea: unexpected error: ${(error as Error)?.message ?? String(error)}`)
  })
  const code = await runCli(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    readLine: async (question) => prompt(question),
    readSecret: readSecretFromTerminal,
    environment: process.env,
    entryDir: import.meta.dir,
    // The Pi host, harness probes and package managers serve starts read config from their working
    // directory, which must not be whatever repository serve was started in. A service starts here.
    leaveStartFolder: () => {
      try {
        process.chdir(homedir())
      } catch {
        // A service account may have no home folder.
        process.chdir(dirname(process.execPath))
      }
    },
  })
  process.exit(code)
}
