/*
 * The Agents pane's harness reads and actions (#400), kept apart from the
 * rendering so the read contract is testable without a DOM. Reads never probe
 * the device: a scan happens only through `rescan`. A failed read becomes a
 * message in `readErrors` (with `retryReads`), never a thrown render error, and
 * the rest of the pane stays usable.
 */
import type {
  DevError,
  HarnessDeviceDefault,
  HarnessPreference,
  HarnessRun,
  RuntimeConnectionInventorySnapshot,
} from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import { createMemo, createSignal, onCleanup } from 'solid-js'

import { createCurrentSignal } from '../current-signal'
import {
  createDevUtilityFenceSource,
  devUtilityContextKey,
  hasDevUtilitySession,
  isDevUtilityContextChanged,
  type DevUtilityContextReader,
} from '../utility-context'
import { createShownResource, sameKey } from '../shown-resource'
import { executeDevUtilityCommand, readDevUtilityCommand } from '../utility-command'
import { createPoll } from '../polling'
import { reopenRun } from './reopen-run'
import {
  buildHarnessInventoryRows,
  HARNESS_RUNS_POLL_MS,
  storedWorkspaceDefault,
  summarizeHarnessDefault,
  type HarnessInventoryRow,
} from './harness-status-model'

/** Runs a version-fenced write, retrying once at the version a stale refusal reports. */
async function fenced(
  initialVersion: number,
  write: (expectedVersion: number) => Promise<unknown>
): Promise<void> {
  let expectedVersion = initialVersion
  for (let attempt = 0; ; attempt += 1) {
    try {
      await write(expectedVersion)
      return
    } catch (error) {
      const typed = (error as { error?: DevError } | null)?.error
      if (attempt === 0 && typed?.code === 'stale_version' && typed.currentVersion !== undefined) {
        expectedVersion = typed.currentVersion
        continue
      }
      throw error
    }
  }
}

/** The message of a typed failure thrown as a failed reply, else a generic one. */
function failureMessage(error: unknown, fallback: string): string {
  const typed = (error as { error?: DevError } | null)?.error
  return typeof typed?.message === 'string' && typed.message.length > 0 ? typed.message : fallback
}

/**
 * A failed read becomes `failure` data so the pane says so beside a retry instead of throwing; a
 * read that only lost its context is superseded, not failed.
 */
async function guarded<T extends object>(
  key: string,
  what: string,
  read: () => Promise<T>,
  empty: T
) {
  try {
    return { contextKey: key, ...(await read()) }
  } catch (error) {
    return {
      ...empty,
      contextKey: key,
      failure: isDevUtilityContextChanged(error)
        ? undefined
        : failureMessage(error, `Couldn't read ${what}.`),
    }
  }
}

export function createHarnessStatusController(
  readContext: DevUtilityContextReader,
  options: Readonly<{
    /** Told the terminal an ended run's agent reopened in. */
    onReopened?: (
      target: Readonly<{ projectId: string; runtimeSessionId: string; terminalId: string }>
    ) => void
  }> = {}
) {
  const context = () => readContext()
  const fences = createDevUtilityFenceSource(context)
  onCleanup(() => fences.dispose())
  const contextKey = () => {
    const current = context()
    return current.runtime.state().status === 'ready' && hasDevUtilitySession(current)
      ? devUtilityContextKey(current)
      : undefined
  }

  // Bumped after a rescan or a default change so the reads below refetch.
  const [tick, setTick] = createSignal(0)
  // Read by the double-submit guard right after an action in the same frame set it.
  const [busy, setBusy] = createCurrentSignal(false)
  const [actionError, setActionError] = createSignal<string | undefined>()
  // Bumped by Try again after a failed read.
  const [retryTick, setRetryTick] = createSignal(0)
  const staticKey = () => {
    const key = contextKey()
    return key ? { key, retry: retryTick() } : undefined
  }
  const refetchKey = () => {
    const key = contextKey()
    return key ? { key, tick: tick(), retry: retryTick() } : undefined
  }

  // The session fence for a read of `key`, unless the context has moved on since.
  const fenceFor = (key: string | undefined) => {
    const fence = key ? fences.capture('session') : undefined
    return fence && devUtilityContextKey(fence.context) === key ? fence : undefined
  }

  const [runs, { refetch: refetchRuns }] = createShownResource<
    Readonly<{ contextKey: string | undefined; items: readonly HarnessRun[]; failure?: string }>,
    { key: string; retry: number }
  >(
    staticKey,
    async ({ key }, info) => {
      const fence = fenceFor(key)
      if (!fence) return { contextKey: undefined, items: [] as readonly HarnessRun[] }
      const read = await guarded(
        key!,
        'the harness runs',
        async () => {
          const page = await readDevUtilityCommand<{ items: readonly HarnessRun[] }>(
            fence,
            'dev.harness.runs',
            { runtimeSessionId: fence.context.runtimeSessionId! }
          )
          return {
            items: (page?.items ?? []).filter(
              (run) =>
                run.runtimeSessionId === fence.context.runtimeSessionId &&
                sameScope(run.scope, fence.context.scope)
            ),
          }
        },
        { items: [] as readonly HarnessRun[] }
      )
      // A quiet re-read that fails keeps the runs it could not replace.
      return info.refetching === 'poll' && 'failure' in read && info.value?.contextKey === key
        ? info.value
        : read
    },
    sameKey
  )
  createPoll(() => refetchRuns('poll'), HARNESS_RUNS_POLL_MS, { immediate: false })
  const [preferences] = createShownResource(
    refetchKey,
    async ({ key }) => {
      const fence = fenceFor(key)
      if (!fence) return { contextKey: undefined, items: [] as readonly HarnessPreference[] }
      return guarded(
        key!,
        'the harness preferences',
        async () => {
          const page = await readDevUtilityCommand<{ items: readonly HarnessPreference[] }>(
            fence,
            'dev.harness.preferences',
            { projectId: fence.context.projectId! }
          )
          return {
            items: (page?.items ?? []).filter(
              (preference) =>
                sameScope(preference.scope, fence.context.scope) &&
                (preference.projectId === undefined ||
                  preference.projectId === fence.context.projectId)
            ),
          }
        },
        { items: [] as readonly HarnessPreference[] }
      )
    },
    sameKey
  )
  // Reads never probe: a device that was never scanned lists nothing until the
  // user rescans. Scanning is always an explicit action.
  const [inventory] = createShownResource(
    refetchKey,
    async ({ key }) => {
      const fence = fenceFor(key)
      if (!fence) return undefined
      return guarded(
        key!,
        'the installed harnesses',
        async () => {
          const snapshot = await readDevUtilityCommand<RuntimeConnectionInventorySnapshot>(
            fence,
            'dev.harness.inventory',
            {}
          )
          return {
            snapshot:
              snapshot && sameScope(snapshot.scope, fence.context.scope) ? snapshot : undefined,
          }
        },
        { snapshot: undefined }
      )
    },
    sameKey
  )
  const [deviceDefault] = createShownResource(
    refetchKey,
    async ({ key }) => {
      const fence = fenceFor(key)
      if (!fence) return undefined
      return guarded(
        key!,
        'the computer default',
        async () => ({
          value: await readDevUtilityCommand<HarnessDeviceDefault>(
            fence,
            'dev.harness.deviceDefault',
            {}
          ),
        }),
        { value: undefined }
      )
    },
    sameKey
  )
  const currentPreferences = (): readonly HarnessPreference[] =>
    preferences()?.contextKey === contextKey()
      ? (preferences()?.items ?? []).filter(
          (preference) =>
            sameScope(preference.scope, context().scope) &&
            (preference.projectId === undefined || preference.projectId === context().projectId)
        )
      : []
  const currentDeviceDefault = (): HarnessDeviceDefault | undefined =>
    deviceDefault()?.contextKey === contextKey() ? deviceDefault()?.value : undefined
  const inventoryRows = createMemo(() =>
    buildHarnessInventoryRows({
      inventory: inventory()?.contextKey === contextKey() ? inventory()?.snapshot : undefined,
      preferences: currentPreferences(),
      deviceDefaultFamily: currentDeviceDefault()?.family,
    })
  )
  const defaultSummary = createMemo(() =>
    summarizeHarnessDefault({
      rows: inventoryRows(),
      preferences: currentPreferences(),
      deviceDefaultFamily: currentDeviceDefault()?.family,
    })
  )

  // Each failed read says so in the pane, once, with a single retry.
  const readErrors = createMemo((): readonly string[] => {
    const key = contextKey()
    const failures = [runs(), preferences(), inventory(), deviceDefault()].flatMap((read) => {
      const result = read as { contextKey?: string; failure?: string } | undefined
      return result?.contextKey === key && result?.failure !== undefined ? [result.failure] : []
    })
    return [...new Set(failures)]
  })
  const inventoryChecked = () =>
    inventory()?.contextKey === contextKey() && inventory()?.snapshot !== undefined
  const retryReads = () => {
    setActionError(undefined)
    setRetryTick((value) => value + 1)
  }

  async function perform(
    action: (fence: NonNullable<ReturnType<typeof fences.capture>>) => Promise<void>
  ) {
    const fence = fences.capture('session')
    if (!fence || busy()) return
    setBusy(true)
    setActionError(undefined)
    try {
      await action(fence)
      setTick((value) => value + 1)
    } catch (error) {
      if (!isDevUtilityContextChanged(error)) {
        setActionError(failureMessage(error, 'The harness change did not complete.'))
      }
    } finally {
      setBusy(false)
    }
  }

  const rescan = () =>
    perform(async (fence) => {
      await executeDevUtilityCommand(fence, 'dev.harness.inventoryRefresh', {})
    })

  const workspaceChoice = (installationId: string) =>
    currentPreferences().find(
      (preference) =>
        preference.harnessInstallationId === installationId &&
        preference.projectId === undefined &&
        preference.rootDefault !== true
    )

  const makeDeviceDefault = (row: HarnessInventoryRow) =>
    perform(async (fence) => {
      await fenced(currentDeviceDefault()?.version ?? 0, (expectedVersion) =>
        executeDevUtilityCommand(fence, 'dev.harness.deviceDefaultUpdate', {
          family: row.family,
          expectedVersion,
        })
      )
    })

  const useInWorkspace = (row: HarnessInventoryRow) =>
    perform(async (fence) => {
      await fenced(workspaceChoice(row.installationId)?.version ?? 0, (expectedVersion) =>
        executeDevUtilityCommand(fence, 'dev.harness.preferenceUpdate', {
          installationId: row.installationId,
          expectedVersion,
          patch: { default: true },
        })
      )
    })

  // The override comes from the stored preference, not the inventory: it stays
  // clearable after its installation has disappeared.
  const useDeviceDefault = () =>
    perform(async (fence) => {
      const override = storedWorkspaceDefault(currentPreferences())
      if (!override) return
      await fenced(override.version, (expectedVersion) =>
        executeDevUtilityCommand(fence, 'dev.harness.preferenceUpdate', {
          installationId: override.harnessInstallationId,
          expectedVersion,
          patch: { default: false },
        })
      )
    })

  /** Opts this workspace in to, or out of, the person's own Claude settings for the harness. */
  const setNativeSettings = (row: HarnessInventoryRow, nativeSettings: boolean) =>
    perform(async (fence) => {
      await fenced(workspaceChoice(row.installationId)?.version ?? 0, (expectedVersion) =>
        executeDevUtilityCommand(fence, 'dev.harness.preferenceUpdate', {
          installationId: row.installationId,
          expectedVersion,
          patch: { nativeSettings },
        })
      )
    })

  /** Reopens an ended run's conversation: its harness starts again in a new terminal. */
  const resume = (run: HarnessRun) =>
    perform(async (fence) => {
      const { runtime, scope, projectId } = fence.context
      const reopened = await reopenRun(runtime, scope!, run)
      if (!reopened.ok) throw { error: { message: reopened.message } }
      setRetryTick((value) => value + 1)
      if (projectId && context().runtimeSessionId === run.runtimeSessionId)
        options.onReopened?.({
          projectId,
          runtimeSessionId: run.runtimeSessionId,
          terminalId: reopened.value.terminalId,
        })
    })

  return {
    contextKey,
    runs: () =>
      runs()?.contextKey === contextKey()
        ? (runs()?.items ?? []).filter(
            (run) =>
              run.runtimeSessionId === context().runtimeSessionId &&
              sameScope(run.scope, context().scope)
          )
        : [],
    preferences: currentPreferences,
    inventoryRows,
    inventoryChecked,
    defaultSummary,
    readErrors,
    retryReads,
    busy,
    actionError,
    rescan,
    makeDeviceDefault,
    useInWorkspace,
    useDeviceDefault,
    setNativeSettings,
    resume,
  }
}
