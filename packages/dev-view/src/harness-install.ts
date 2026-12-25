// One-click harness install from the dev view, the terminal's agent menu and Settings.
//
// The desktop runs the harness's own official installer (`dev.harness.install`) and answers at
// once; this controller then reads `dev.harness.installStatus` until the install settles. Ready
// means discovery found the harness installed, so it is an ordinary user install from then on.
import type {
  DevCommand,
  DevReply,
  HarnessInstallState,
  HarnessInstallStatus,
  Scope,
} from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_harness_install,
  devOperationMetadataFor_dev_harness_installStatus,
} from '@adea-ai/types/dev-runtime-operation-metadata'
import { HARNESS_CATALOG, type HarnessCatalogEntry } from '@adea-ai/types/harness-catalog'
import { dismissNotice, notifyError } from '@adea-ai/app-ui/lib/notify'
import { createCurrentSignal } from './current-signal'

import { buildDevCommandFromMetadata } from './browser/command-core'

export type HarnessInstallPort = Readonly<{
  install(harnessId: string): Promise<HarnessInstallStatus>
  status(harnessId: string): Promise<HarnessInstallStatus>
}>

export type HarnessInstallView = Readonly<{
  state: HarnessInstallState
  /** Plain words for a failed install; never the installer's own output. */
  error?: string
}>

/** The install port over the Dev Runtime command path. A refused reply rejects. */
export function runtimeHarnessInstallPort(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
}): HarnessInstallPort {
  const run = async (
    metadata:
      | typeof devOperationMetadataFor_dev_harness_install
      | typeof devOperationMetadataFor_dev_harness_installStatus,
    harnessId: string
  ): Promise<HarnessInstallStatus> => {
    const reply = await options.execute(
      buildDevCommandFromMetadata(metadata, { scope: options.scope, body: { harnessId } })
    )
    if (!reply.ok) throw new Error(reply.error.message)
    return reply.value as HarnessInstallStatus
  }
  return {
    install: (harnessId) => run(devOperationMetadataFor_dev_harness_install, harnessId),
    status: (harnessId) => run(devOperationMetadataFor_dev_harness_installStatus, harnessId),
  }
}

const POLL_MS = 1500
/** The desktop gives an installer ten minutes; stop asking a little after that. */
const POLL_LIMIT_MS = 11 * 60_000

export function installFailureText(name: string, status: HarnessInstallStatus): string {
  if (status.lastErrorCode === 'capability_unavailable' && status.lastError)
    return status.lastError.endsWith('.') ? status.lastError : `${status.lastError}.`
  if (status.lastErrorCode === 'remote_unavailable')
    return `${name} could not be downloaded. Check your connection and try again.`
  if (status.lastErrorCode === 'timeout') return `${name} took too long to install. Try again.`
  if (status.lastErrorCode === 'not_found')
    return `${name} installed, but ADEA could not find it. Try Rescan.`
  return `${name} could not be installed. Try again.`
}

const nameOf = (id: string) => HARNESS_CATALOG.find((entry) => entry.id === id)?.displayName ?? id

const toastKey = (id: string) => `harness-install-error:${id}`

/**
 * Tracks installs by harness id. `install` resolves once the install settles (ready or failed);
 * `onReady` runs for each harness that becomes ready, so the caller can re-read its inventory.
 */
export function createHarnessInstallController(
  port: HarnessInstallPort,
  options: Readonly<{
    onReady?: (status: HarnessInstallStatus) => void
    sleep?: (ms: number) => Promise<void>
    now?: () => number
  }> = {}
) {
  const [views, setViews] = createCurrentSignal<Readonly<Record<string, HarnessInstallView>>>({})
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)))
  const now = options.now ?? Date.now
  const set = (id: string, view: HarnessInstallView) =>
    setViews((current) => ({ ...current, [id]: view }))
  // Told here, not by the view it was started from: an install takes a minute, and the person has
  // often closed the dialog, the terminal or Settings by the time it fails. One toast per harness.
  const fail = (id: string, error: string) => {
    set(id, { state: 'failed', error })
    notifyError(error, { key: toastKey(id) })
  }
  const settle = (status: HarnessInstallStatus): HarnessInstallStatus => {
    if (status.state === 'failed')
      fail(status.harnessId, installFailureText(nameOf(status.harnessId), status))
    else set(status.harnessId, { state: status.state })
    if (status.state === 'ready') options.onReady?.(status)
    return status
  }

  /** Reads an install that `first` started or found running until it settles. */
  const follow = async (
    id: string,
    first: () => Promise<HarnessInstallStatus>
  ): Promise<HarnessInstallStatus | undefined> => {
    set(id, { state: 'installing' })
    dismissNotice(toastKey(id))
    try {
      let status = await first()
      const deadline = now() + POLL_LIMIT_MS
      while (status.state === 'installing' && now() < deadline) {
        await sleep(POLL_MS)
        status = await port.status(id)
      }
      if (status.state === 'installing') {
        fail(id, `${nameOf(id)} is still installing. Check again soon.`)
        return status
      }
      return settle(status)
    } catch {
      fail(id, `${nameOf(id)} could not be installed. Try again.`)
      return undefined
    }
  }

  return {
    /** The install state ADEA knows for `id`, if an install was started or read here. Reactive. */
    view: (id: string): HarnessInstallView | undefined => views()[id],
    /** True while any install runs. Reactive. */
    busy: (): boolean => Object.values(views()).some((view) => view.state === 'installing'),
    async install(id: string): Promise<HarnessInstallStatus | undefined> {
      if (views()[id]?.state === 'installing') return undefined
      return follow(id, () => port.install(id))
    },
    /** Picks up an install that was already running, as when Settings closed and opened again. */
    async resume(id: string): Promise<void> {
      if (views()[id]) return
      const status = await port.status(id).catch(() => undefined)
      if (status?.state !== 'installing' || views()[id]) return
      await follow(id, async () => status)
    },
  }
}

export type HarnessInstallController = ReturnType<typeof createHarnessInstallController>

/** The highlighted harnesses (Claude Code, Codex, Antigravity, Pi), in the order the picker shows them. */
export const preferredHarnesses = (): readonly HarnessCatalogEntry[] =>
  HARNESS_CATALOG.filter((entry) => entry.preferred)

/** The rest, behind Discover more. */
export const moreHarnesses = (): readonly HarnessCatalogEntry[] =>
  HARNESS_CATALOG.filter((entry) => !entry.preferred)
