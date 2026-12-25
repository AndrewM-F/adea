// Holds an update whose Pi host cannot reopen this machine's agent data (issue #295). A Pi store
// records the newest Pi runtime that opened it, and an older runtime refuses those sessions
// (`PI_STORED_RUNTIME_IDENTITY_MISMATCH`) only after it has started on the live store, by which
// time it can already strand an in-flight turn. So the target's runtime is read from its published
// pin (`pi-host-pin.json` beside the release's other assets) before anything is downloaded, and an
// older one is not installed: the running version and its data stay as they are, and the version
// dialog says why. A backup is never treated as proof that an older host can reopen the data.
import { createHash } from 'node:crypto'

import type { DesktopUpdater, DesktopUpdateStatus } from '@adea-ai/app-framework/desktop-updater'

import { comparePiRuntime, parsePiRuntime } from './pi-device/pi-runtime'

/** The release asset that carries a release's pi-host pin (apps/desktop/shell/src/pi-device). */
export const PI_HOST_PIN_RELEASE_ASSET = 'pi-host-pin.json'

/**
 * The Pi runtime of every release published before releases carried their pin: the only one in the
 * feed, v0.144.1, pins workspace-v10.1.23 (Pi 1.6.0), and no older release is ever offered.
 */
const UNPUBLISHED_PIN_PI_RUNTIME = '1.6.0'

const FETCH_TIMEOUT_MS = 10_000
const MAX_PIN_BYTES = 4096

/** Why `version` must not be installed over data `storeRuntime` opened, or undefined if it may. */
export function piRuntimeHold(
  version: string,
  storeRuntime: string,
  targetRuntime: string | undefined
): string | undefined {
  const target = targetRuntime ?? UNPUBLISHED_PIN_PI_RUNTIME
  if (comparePiRuntime(target, storeRuntime) >= 0) return undefined
  const outcome =
    'so it was not installed. Nothing changed; keep this version until a newer one is out.'
  return targetRuntime
    ? `ADEA ${version} can't open your agent data (it runs Pi ${targetRuntime}; your data needs Pi ${storeRuntime}), ${outcome}`
    : `ADEA ${version} doesn't say whether it can open your agent data (it needs Pi ${storeRuntime}), ${outcome}`
}

/** A status whose version ADEA will not install: nothing to retry, unlike any other failure. */
type HeldUpdateStatus = DesktopUpdateStatus & { held?: true }

/**
 * The updater, with an install held when its target's Pi runtime is older than `storeRuntime()`.
 * A held version reports `failed` with the reason for as long as it is the one on offer. A pin
 * that could not be read fails only that install, so the next one asks again.
 */
export function guardPiRuntimeUpdates(
  updater: DesktopUpdater,
  options: Readonly<{
    storeRuntime: () => string | undefined
    targetRuntime: (version: string) => Promise<string | undefined>
    log?: (line: string) => void
  }>
): DesktopUpdater {
  let held: { version: string; error: string } | undefined
  let installing = 0
  const withHold = (status: DesktopUpdateStatus): HeldUpdateStatus =>
    held &&
    status.available_version === held.version &&
    (status.phase === 'available' || status.phase === 'installed')
      ? { ...status, phase: 'failed', error: held.error, restart_required: false, held: true }
      : status
  return {
    ...updater,
    async status() {
      const status = await updater.status()
      // The runtime check comes before the updater's own phases. The dialog polls only while an
      // install is in flight, so an offer reported here would hide the download that follows.
      if (installing > 0 && status.phase === 'available') return { ...status, phase: 'downloading' }
      return withHold(status)
    },
    check: async () => withHold(await updater.check()),
    async install(request) {
      installing += 1
      try {
        const store = request.approved ? parsePiRuntime(options.storeRuntime()) : undefined
        if (store) {
          let unread = false
          const target = await options.targetRuntime(request.expectedVersion).catch(() => {
            unread = true
            return undefined
          })
          const error = piRuntimeHold(request.expectedVersion, store, parsePiRuntime(target))
          if (error && unread) {
            held = undefined
            options.log?.(
              `update ${request.expectedVersion} not installed: its Pi pin is unreadable`
            )
            return {
              ...(await updater.status()),
              phase: 'failed',
              error: `ADEA couldn't check whether ${request.expectedVersion} can open your agent data, so it was not installed. Check your connection and try again.`,
              restart_required: false,
            }
          }
          if (error) {
            held = { version: request.expectedVersion, error }
            options.log?.(
              `update ${request.expectedVersion} held: Pi ${target ?? 'unknown'} cannot reopen data from Pi ${store}`
            )
            return withHold(await updater.status())
          }
        }
        held = undefined
        return await updater.install(request)
      } finally {
        installing -= 1
      }
    },
  }
}

/**
 * Reads a release's Pi runtime from the pin it publishes in the release feed (`feed` ends in `/`),
 * checked against the size and sha256 its `release.json` lists. Undefined when the release
 * publishes no pin; rejects when the feed cannot be reached or answers with an error.
 */
export function releaseFeedPiRuntime(
  feed: string,
  fetchImpl: typeof fetch = fetch
): (version: string) => Promise<string | undefined> {
  const read = async (url: string, limit: number): Promise<Uint8Array | undefined> => {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (response.status === 404) return undefined
    if (!response.ok) throw new Error(`the release feed answered ${response.status}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    return bytes.byteLength <= limit ? bytes : undefined
  }
  return async (version) => {
    if (!/^\d+\.\d+\.\d+$/.test(version)) return undefined
    const base = `${feed}v${version}/`
    const listing = await read(`${base}release.json`, 262_144)
    if (!listing) return undefined
    const release = JSON.parse(new TextDecoder().decode(listing)) as {
      assets?: { name?: unknown; size?: unknown; sha256?: unknown }[]
    }
    const asset = release.assets?.find((entry) => entry?.name === PI_HOST_PIN_RELEASE_ASSET)
    if (!asset || typeof asset.size !== 'number' || typeof asset.sha256 !== 'string')
      return undefined
    const bytes = await read(`${base}${PI_HOST_PIN_RELEASE_ASSET}`, MAX_PIN_BYTES)
    if (
      !bytes ||
      bytes.byteLength !== asset.size ||
      createHash('sha256').update(bytes).digest('hex') !== asset.sha256
    )
      return undefined
    const pin = JSON.parse(new TextDecoder().decode(bytes)) as { piRuntime?: unknown } | null
    return parsePiRuntime(pin?.piRuntime)
  }
}
