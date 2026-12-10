// Local developer control plane protocol for Adea (Dev).
//
// Strictly gated to developer builds (`ADEA_CLIENT_DEV_URL` / `isDeveloperApp`).
// Runs over an owner-only Unix domain socket (mode 0600) so any agent running inside
// Herdr or externally on the same machine can inspect, pull, restart, and drive Adea (Dev)
// without weakening the M10 loopback HTTP gate that protects the renderer channel.
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

export const DEV_CONTROL_SOCKET_ENV = 'ADEA_DEV_CONTROL_SOCKET'
const DEV_CONTROL_SOCKET_FILE = 'dev-control.sock'
export const DEV_PULL_LOCK_FILE = 'dev-pull.lock'

/** Exit code that tells `live.ts` + `live-launcher.ts` to do a full runner restart (reinstall/rebuild/restart). */
export const DEV_CONTROL_FULL_RESTART_EXIT_CODE = 75
/** Exit code that tells `live.ts` to immediately restart only the shell process (Vite stays up). */
export const DEV_CONTROL_SHELL_RESTART_EXIT_CODE = 76

/** Unix domain socket `sun_path` holds 108 bytes including null terminator on Linux/macOS. */
const MAX_SOCKET_PATH_BYTES = 104
export const MAX_CONTROL_REQUEST_BYTES = 256 * 1024
export const DEFAULT_CONTROL_TIMEOUT_MS = 15_000

export type DevControlRequest = Readonly<{
  id: string
  method: string
  params?: Record<string, unknown>
}>

export type DevControlError = Readonly<{
  code: string
  message: string
}>

export type DevControlResponse =
  | Readonly<{ id: string; ok: true; result: unknown }>
  | Readonly<{ id: string; ok: false; error: DevControlError }>

type DevControlHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>

export type DevControlHandlers = Readonly<Record<string, DevControlHandler>>

/**
 * Computes the owner-only control socket path for a given `dataDir`.
 * Falls back to a short hashed path under `XDG_RUNTIME_DIR` or `tmpdir()` if `sun_path` would exceed OS limits.
 */
export function devControlSocketPath(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
  runtimeDir: string | undefined = process.env.XDG_RUNTIME_DIR
): string {
  if (platform === 'win32') {
    const hash = createHash('sha256').update(dataDir.toLowerCase()).digest('hex').slice(0, 16)
    return `\\\\.\\pipe\\adea-dev-control-${hash}`
  }
  const direct = join(dataDir, DEV_CONTROL_SOCKET_FILE)
  if (Buffer.byteLength(direct) <= MAX_SOCKET_PATH_BYTES) return direct
  const baseDir = runtimeDir && runtimeDir.trim() !== '' ? runtimeDir : tmpdir()
  const hash = createHash('sha256').update(dataDir).digest('hex').slice(0, 16)
  return join(baseDir, `adea-dev-${hash}.sock`)
}

/**
 * Default socket path discovery for CLI & MCP clients:
 * 1. Explicit `ADEA_DEV_CONTROL_SOCKET` env var (auto-injected into Herdr terminals by Adea (Dev))
 * 2. Explicit `ADEA_DATA_DIR` / `ADEA_LIVE_DATA_DIR` env var
 * 3. Default macOS `~/Library/Application Support/Adea Live` data directory
 */
export function resolveDevControlSocketPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string {
  const explicit = env[DEV_CONTROL_SOCKET_ENV]?.trim()
  if (explicit) return explicit
  const dataDir =
    env.ADEA_LIVE_DATA_DIR?.trim() ||
    env.ADEA_DATA_DIR?.trim() ||
    (platform === 'darwin'
      ? join(home, 'Library/Application Support/Adea Live')
      : join(home, '.local/share/adea-live'))
  return devControlSocketPath(dataDir, platform, env.XDG_RUNTIME_DIR)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseControlRequest(line: string): DevControlRequest | DevControlError {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { code: 'invalid_json', message: 'Request must be valid JSON.' }
  }
  if (!isRecord(parsed)) {
    return { code: 'invalid_request', message: 'Request must be a JSON object.' }
  }
  const id = typeof parsed.id === 'string' && parsed.id.trim() !== '' ? parsed.id : '0'
  const method = typeof parsed.method === 'string' ? parsed.method.trim() : ''
  if (!method) {
    return { code: 'invalid_request', message: 'Request is missing a method.' }
  }
  if (parsed.params !== undefined && !isRecord(parsed.params)) {
    return { code: 'invalid_params', message: 'Request params must be an object.' }
  }
  return {
    id,
    method,
    ...(parsed.params ? { params: parsed.params } : {}),
  }
}
