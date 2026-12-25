/**
 * `@adea-ai/app-sdk/sidecar`: what an installed app's sidecar (the process Adea runs with its own
 * Bun, `adea-app.json` `sidecar`) reads of its app. Node/Bun only; never import it from a view.
 *
 *   import { readAppSettings, readAppSecret, sidecarContext } from '@adea-ai/app-sdk/sidecar'
 *   const settings = readAppSettings(fields)        // what the view saved, over the defaults
 *   const token = readAppSecret('apiKey')           // a `secret` setting, from the environment
 *
 * Settings and storage are read from the file Adea keeps them in (`ADEA_APP_STORAGE_FILE`) at each
 * call, so a sidecar that reads them when it needs them sees the view's latest values. Secrets are
 * kept in the OS credential store and reach the sidecar only as its environment when it starts:
 * after the view changes one, it calls `host.restartSidecar()` so a fresh sidecar gets it.
 *
 * A sidecar that offers agents a stdio MCP server can keep its secrets out of the harness's
 * command line: `serveStdioLaunches` runs the server inside the sidecar, and the `stdio` entry it
 * returns (for the ready line) starts a small relay, `relayStdioLaunch`, that only carries bytes.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  APP_SETTINGS_STORAGE_KEY,
  APP_STORAGE_KEY_PREFIX,
  resolveSettings,
  type AppSettingField,
  type AppSettingValues,
} from './settings'

type Env = Readonly<Record<string, string | undefined>>

export type AppSidecarContext = Readonly<{
  id: string
  /** The app's own data folder; kept across updates. */
  dataDir: string
  /** Where Adea keeps the app's settings and `host.storage` values. */
  storageFile: string
  /** The permissions the owner granted. */
  grants: readonly string[]
  /** A project-scoped sidecar's project folder (`--root`). */
  root?: string
  /** The installed package's folder (its `adea-app.json`). */
  packageDir?: string
}>

export class AppSidecarError extends Error {}

/** The app this sidecar runs for, from what Adea started it with. */
export function sidecarContext(
  env: Env = process.env,
  argv: readonly string[] = process.argv
): AppSidecarContext {
  const id = env.ADEA_APP_ID
  const dataDir = env.ADEA_APP_DATA_DIR
  if (!id || !dataDir) throw new AppSidecarError('not started by ADEA (ADEA_APP_ID is not set)')
  const at = argv.lastIndexOf('--root')
  // Older Adea hosts append the resolved root to the manifest's arguments.
  const root = env.ADEA_APP_PROJECT_ROOT ?? (at >= 0 ? argv[at + 1] : undefined)
  return Object.freeze({
    id,
    dataDir,
    storageFile: env.ADEA_APP_STORAGE_FILE ?? join(dataDir, 'adea-storage.json'),
    grants: Object.freeze((env.ADEA_APP_GRANTS ?? '').split(',').filter(Boolean)),
    ...(root ? { root } : {}),
    ...(env.ADEA_APP_PACKAGE_DIR ? { packageDir: env.ADEA_APP_PACKAGE_DIR } : {}),
  })
}

/** The settings the app's `adea-app.json` declares, or undefined when it declares none. */
export function manifestSettings(
  context: AppSidecarContext = sidecarContext()
): readonly AppSettingField[] | undefined {
  if (!context.packageDir) return undefined
  try {
    const manifest = JSON.parse(
      readFileSync(join(context.packageDir, 'adea-app.json'), 'utf8')
    ) as { settings?: unknown }
    return Array.isArray(manifest.settings) ? (manifest.settings as AppSettingField[]) : undefined
  } catch {
    return undefined
  }
}

function readStore(context: AppSidecarContext): Readonly<Record<string, unknown>> {
  if (!existsSync(context.storageFile)) return {}
  try {
    const raw = JSON.parse(readFileSync(context.storageFile, 'utf8')) as unknown
    return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** A `host.storage` value the app's view saved, or undefined. */
export function readAppStorage(
  key: string,
  context: AppSidecarContext = sidecarContext()
): unknown {
  const store = readStore(context)
  const name = `${APP_STORAGE_KEY_PREFIX}${key}`
  return Object.hasOwn(store, name) ? store[name] : undefined
}

/**
 * The app's settings. With the app's fields (by default those its `adea-app.json` declares),
 * every value is checked against its field and missing ones are the defaults (as the view sees
 * them); with none, the stored record as it is.
 */
export function readAppSettings(
  fields?: readonly AppSettingField[],
  context: AppSidecarContext = sidecarContext()
): AppSettingValues {
  fields ??= manifestSettings(context)
  const stored = readStore(context)[APP_SETTINGS_STORAGE_KEY]
  const record =
    typeof stored === 'object' && stored !== null && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : undefined
  if (fields) return resolveSettings(fields, record)
  return Object.freeze(
    Object.fromEntries(
      Object.entries(record ?? {}).filter((entry): entry is [string, AppSettingValues[string]] =>
        ['string', 'number', 'boolean'].includes(typeof entry[1])
      )
    )
  )
}

/**
 * The variable Adea passes secret `key` in: `apiKey` and `api_key` are both
 * `ADEA_APP_SECRET_API_KEY`. The desktop's app-packages/host.ts has the same function.
 */
export function appSecretEnvName(key: string): string {
  return `ADEA_APP_SECRET_${key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}`
}

/** A `secret` setting's value, or undefined when the owner hasn't set it. */
export function readAppSecret(key: string, env: Env = process.env): string | undefined {
  const value = env[appSecretEnvName(key)]
  return value === undefined || value === '' ? undefined : value
}

/** What a stdio launch runs inside the sidecar. */
export type StdioLaunchCommand = Readonly<{
  command: string
  args: readonly string[]
  env: Readonly<Record<string, string>>
  cwd?: string
}>

/** A stdio MCP server as harness launches take it (the ready line's `stdio`). */
export type StdioServerEntry = Readonly<{
  command: string
  args: readonly string[]
  env: Readonly<Record<string, string>>
}>

export const LAUNCH_SOCKET_ENV = 'ADEA_APP_LAUNCH_SOCKET'

/** How long a command has to answer what it was sent and exit once its client closed stdin. */
const SESSION_END_GRACE_MS = 5_000

/** Opt-outs the sidecar got from Adea, kept for the programs it starts. */
const TELEMETRY_OPT_OUTS = [
  'DO_NOT_TRACK',
  'GH_TELEMETRY',
  'GOOSE_TELEMETRY_OFF',
  'DISABLE_TELEMETRY',
  'DISABLE_ERROR_REPORTING',
  'SBX_NO_TELEMETRY',
]

/**
 * Runs `launch()`'s command once per harness session, inside this sidecar, on a socket only this
 * user can open. Put the returned `stdio` in the ready line: a harness runs it, and the relay it
 * starts carries the session's stdin and stdout to the command. Secrets stay in the sidecar's
 * environment; neither the harness's arguments nor its config ever hold them.
 */
export async function serveStdioLaunches(
  launch: () => StdioLaunchCommand | Promise<StdioLaunchCommand>,
  options: Readonly<{
    /** The relay's arguments after Bun: this script and `launch` by default. */
    args?: readonly string[]
    /** More of the relay's environment (no secrets: harness configs are readable). */
    env?: Readonly<Record<string, string>>
    onError?: (error: unknown) => void
  }> = {}
): Promise<Readonly<{ stdio: StdioServerEntry; close(): void }>> {
  // A private folder (0700) holds the socket; short, so it fits the platform's path limit.
  const dir = mkdtempSync(join(tmpdir(), 'adea-app-'))
  const path =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\${dir.split(/[\\/]/).pop()}-launch`
      : join(dir, 'launch.sock')
  const sessions = new Set<() => void>()
  // Half open: a client may close its stdin right after sending, and still reads the answers.
  const server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
    void Promise.resolve()
      .then(launch)
      .then((command) => {
        // The session ended, with nothing sent, while its command was being prepared.
        if (socket.destroyed || socket.readableEnded) return void socket.destroy()
        const telemetry = Object.fromEntries(
          TELEMETRY_OPT_OUTS.flatMap((name) =>
            process.env[name] === undefined ? [] : [[name, process.env[name]!]]
          )
        )
        const child = spawn(command.command, [...command.args], {
          env: { ...command.env, ...telemetry },
          ...(command.cwd ? { cwd: command.cwd } : {}),
          stdio: ['pipe', 'pipe', 'inherit'],
        })
        const end = () => {
          socket.destroy()
          child.kill()
        }
        sessions.add(end)
        socket.pipe(child.stdin)
        child.stdout.pipe(socket)
        child.stdin.on('error', () => socket.destroy())
        socket.on('error', () => child.kill())
        // The client closed its side: the command ends on its own, or is ended.
        let ending: ReturnType<typeof setTimeout> | undefined
        socket.on('end', () => {
          ending = setTimeout(end, SESSION_END_GRACE_MS)
        })
        socket.on('close', () => {
          clearTimeout(ending)
          sessions.delete(end)
          child.kill()
        })
        child.on('error', (error) => {
          options.onError?.(error)
          socket.destroy()
        })
        child.on('exit', () => socket.end())
      })
      .catch((error: unknown) => {
        options.onError?.(error)
        socket.destroy()
      })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => resolve())
  })
  const script = process.argv[1]
  if (!script) throw new AppSidecarError('the sidecar script is unknown')
  const context = sidecarContext()
  // The harness starts the relay in its project's folder: an empty config keeps that folder's
  // bunfig.toml and .env out of it.
  const config = join(dir, 'bunfig.toml')
  writeFileSync(config, '')
  const relay = ['--no-install', '--no-env-file', `--config=${config}`, script, 'launch']
  return Object.freeze({
    stdio: Object.freeze({
      command: process.execPath,
      args: Object.freeze([...(options.args ?? relay)]),
      env: Object.freeze({
        ...options.env,
        ADEA_APP_ID: context.id,
        ADEA_APP_DATA_DIR: context.dataDir,
        ADEA_APP_STORAGE_FILE: context.storageFile,
        [LAUNCH_SOCKET_ENV]: path,
      }),
    }),
    close() {
      for (const end of sessions) end()
      server.close()
      rmSync(dir, { recursive: true, force: true })
    },
  })
}

/**
 * The harness side of `serveStdioLaunches`: connects to the sidecar and carries this process's
 * stdin and stdout until either side closes. Run it for the `launch` argument.
 */
export function relayStdioLaunch(env: Env = process.env): Promise<number> {
  const path = env[LAUNCH_SOCKET_ENV]
  if (!path) return Promise.reject(new AppSidecarError(`${LAUNCH_SOCKET_ENV} is not set`))
  return new Promise((resolve) => {
    const socket = connect(path)
    socket.on('error', (error) => {
      process.stderr.write(`ADEA app: the app's sidecar is not running (${error.message})\n`)
      resolve(1)
    })
    socket.on('connect', () => {
      process.stdin.pipe(socket)
      socket.pipe(process.stdout)
    })
    process.stdin.on('end', () => socket.end())
    socket.on('close', () => resolve(0))
  })
}
