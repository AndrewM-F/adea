import {
  normalizeWindowGlass,
  normalizeWindowTransparency,
  type WindowOpacityChoice,
} from '@adea-ai/workspace-ui/window-opacity'
import type {
  WorkspacePreferences,
  WorkspaceSettingsProvider,
} from '@adea-ai/workspace-ui/platform'
import {
  normalizeWorkspacePreferences,
  changeWorkspacePreferences,
  PreferenceSaveOutcomeUnknown,
} from '@adea-ai/workspace-ui/preferences'

export type DesktopPreferencesRequest = (
  command:
    | 'desktop_preferences_snapshot'
    | 'desktop_preferences_compare_save'
    | 'desktop_preferences_fence',
  args?: Readonly<{ revision: string; preferences: WorkspacePreferences }>
) => Promise<unknown>

type Snapshot = {
  revision: string
  preferences: WorkspacePreferences
  /**
   * What a newer Adea saved that this one cannot use, settings and choices alike: written back
   * untouched, unless the person makes another choice for it here.
   */
  unread: Record<string, unknown>
}
type PreferenceKey = keyof WorkspacePreferences
const sameValue = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
type Cancellation = { cancelled: boolean; dispatched: boolean; signal: Promise<void> }
const cancelled = Symbol('cancelled preference operation')

/** Retry a failed Window Opacity save once, without replaying a superseded choice. */
export function createWindowOpacityMirror(
  update: (choice: WindowOpacityChoice) => Promise<void>,
  retryDelayMs = 500,
  whenSettled: () => Promise<void> = () => Promise.resolve(),
  onFailure?: (choice: WindowOpacityChoice, retry: () => void) => void
): (choice: WindowOpacityChoice) => void {
  if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 2_147_483_647)
    throw new Error('Invalid window opacity retry delay')
  let generation = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  return (choice) => {
    const mine = ++generation
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    retryTimer = undefined
    const reportFailure = () => {
      if (mine !== generation) return
      let used = false
      try {
        onFailure?.(choice, () => {
          if (used || mine !== generation) return
          used = true
          void Promise.resolve()
            .then(whenSettled)
            .then(() => {
              if (mine === generation) attempt(true)
            })
            .catch(reportFailure)
        })
      } catch {
        // A notification failure must not become an unhandled rejection.
      }
    }
    const attempt = (retry: boolean) => {
      let result: Promise<void>
      try {
        // Invoke immediately so the provider records the latest intent before
        // another settings write can be enqueued.
        result = update(choice)
      } catch (error) {
        result = Promise.reject(error)
      }
      void result.catch(() => {
        if (mine !== generation) return
        if (!retry) {
          reportFailure()
          return
        }
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          // The caller can time out before the provider finishes fencing the
          // original request. Wait for that bounded recovery before retrying.
          void Promise.resolve()
            .then(whenSettled)
            .then(() => {
              if (mine === generation) attempt(false)
            })
            .catch(reportFailure)
        }, retryDelayMs)
      })
    }
    attempt(true)
  }
}

async function wait<T>(operation: Promise<T>, cancellation: Cancellation): Promise<T> {
  if (cancellation.cancelled) throw cancelled
  return Promise.race([
    operation,
    cancellation.signal.then(() => {
      throw cancelled
    }),
  ])
}

function snapshot(value: unknown): Snapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid desktop preferences snapshot')
  const record = value as Record<string, unknown>
  if (typeof record.revision !== 'string' || !record.revision)
    throw new Error('Invalid desktop preferences revision')
  const preferences = normalizeWorkspacePreferences(record.preferences)
  const saved = record.preferences
  const unread = Object.fromEntries(
    Object.entries(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}).filter(
      ([key, kept]) => key !== 'version' && !sameValue(kept, preferences[key as PreferenceKey])
    )
  )
  return { revision: record.revision, preferences, unread }
}

/** `next` as it is saved over `current`: with everything unread that it did not change. */
function withUnread(current: Snapshot, next: WorkspacePreferences): WorkspacePreferences {
  const kept = Object.entries(current.unread).filter(([key]) =>
    sameValue(next[key as PreferenceKey], current.preferences[key as PreferenceKey])
  )
  return { ...next, ...Object.fromEntries(kept) }
}

/** Serialize preference intents and fence a write whose result becomes uncertain. */
export function createFencedDesktopSettingsProvider(
  request: DesktopPreferencesRequest,
  options: { timeoutMs?: number } = {}
): WorkspaceSettingsProvider & {
  updateWindowOpacity(choice: WindowOpacityChoice): Promise<void>
  updateWindowTransparency(value: number | null): Promise<void>
  updateWindowGlass(value: number | null): Promise<void>
  whenSettled(): Promise<void>
} {
  const timeoutMs = options.timeoutMs ?? 10_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)
    throw new Error('Invalid preferences timeout')
  let pending: Promise<void> = Promise.resolve()
  let latestOpacity: WindowOpacityChoice | undefined
  let latestTransparency: number | null | undefined
  let latestGlass: number | null | undefined
  // A Window Opacity intent not saved yet wins over a settings write still carrying the old value.
  const opacityIntents = () => ({
    ...(latestOpacity === undefined ? {} : { windowOpacity: latestOpacity }),
    ...(latestTransparency === undefined ? {} : { windowTransparency: latestTransparency }),
    ...(latestGlass === undefined ? {} : { windowGlass: latestGlass }),
  })
  // Once stored, the saved value rules: another window may have changed it since.
  const retireStoredIntents = (stored: WorkspacePreferences) => {
    if (latestOpacity === stored.windowOpacity) latestOpacity = undefined
    if (latestTransparency === stored.windowTransparency) latestTransparency = undefined
    if (latestGlass === stored.windowGlass) latestGlass = undefined
  }
  let needsFence = false

  const fence = async (cancellation: Cancellation) => {
    snapshot(
      await wait(
        Promise.resolve().then(() => request('desktop_preferences_fence')),
        cancellation
      )
    )
    needsFence = false
  }

  const enqueue = <T>(operation: (cancellation: Cancellation) => Promise<T>, mutates: boolean) => {
    let cancel!: () => void
    const cancellation: Cancellation = {
      cancelled: false,
      dispatched: false,
      signal: new Promise<void>((resolve) => (cancel = resolve)),
    }
    const task = pending.then(async () => {
      if (cancellation.cancelled) throw cancelled
      if (needsFence) {
        try {
          await fence(cancellation)
        } catch (error) {
          throw new PreferenceSaveOutcomeUnknown('An earlier preference save remains unconfirmed', {
            cause: error,
          })
        }
      }
      if (cancellation.cancelled) throw cancelled
      return operation(cancellation)
    })
    pending = task.then(
      () => undefined,
      () => undefined
    )
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        cancellation.cancelled = true
        cancel()
        reject(
          mutates && (cancellation.dispatched || needsFence)
            ? new PreferenceSaveOutcomeUnknown('Desktop preference save outcome is unknown')
            : new Error('Desktop preferences request timed out')
        )
      }, timeoutMs)
      task.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (error) => {
          clearTimeout(timer)
          reject(error === cancelled ? new Error('Desktop preferences request timed out') : error)
        }
      )
    })
  }

  const read = async (cancellation: Cancellation) =>
    snapshot(
      await wait(
        Promise.resolve().then(() => request('desktop_preferences_snapshot')),
        cancellation
      )
    )

  const save = async (
    cancellation: Cancellation,
    makeNext: (current: WorkspacePreferences) => WorkspacePreferences
  ): Promise<WorkspacePreferences> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      cancellation.dispatched = false
      const current = await read(cancellation)
      const next = normalizeWorkspacePreferences(makeNext(current.preferences))
      if (cancellation.cancelled) throw cancelled
      let reply: unknown
      try {
        reply = await wait(
          Promise.resolve().then(() => {
            if (cancellation.cancelled) throw cancelled
            cancellation.dispatched = true
            return request('desktop_preferences_compare_save', {
              revision: current.revision,
              preferences: withUnread(current, next),
            })
          }),
          cancellation
        )
        if (
          !reply ||
          typeof reply !== 'object' ||
          typeof (reply as { updated?: unknown }).updated !== 'boolean' ||
          typeof (reply as { revision?: unknown }).revision !== 'string' ||
          !(reply as { revision: string }).revision
        )
          throw new Error('Invalid desktop preferences save response')
      } catch (error) {
        if (!cancellation.dispatched) throw error
        // A dispatched request can still commit after a timeout or transport error.
        // Do not admit later writes until the shell acknowledges a new revision.
        needsFence = true
        let cancelRecovery!: () => void
        const recovery: Cancellation = {
          cancelled: false,
          dispatched: false,
          signal: new Promise<void>((resolve) => (cancelRecovery = resolve)),
        }
        const timer = setTimeout(() => {
          recovery.cancelled = true
          cancelRecovery()
        }, timeoutMs)
        try {
          await fence(recovery)
        } catch {
          // A later operation will retry fencing before it can read or write.
        } finally {
          clearTimeout(timer)
        }
        throw new PreferenceSaveOutcomeUnknown('Desktop preference save outcome is unknown', {
          cause: error,
        })
      }
      if ((reply as { updated: boolean }).updated) {
        retireStoredIntents(next)
        return next
      }
      cancellation.dispatched = false
    }
    throw new Error('Desktop preferences changed repeatedly')
  }

  return Object.freeze({
    whenSettled: () => pending,
    load: () => enqueue(async (cancellation) => (await read(cancellation)).preferences, false),
    save(preferences) {
      const input = normalizeWorkspacePreferences(preferences)
      return enqueue(
        (cancellation) =>
          save(cancellation, (current) => ({
            ...input,
            windowOpacity: current.windowOpacity,
            windowTransparency: current.windowTransparency,
            windowGlass: current.windowGlass,
            ...opacityIntents(),
          })),
        true
      )
    },
    update(patch) {
      const changes = { ...patch }
      return enqueue(
        (cancellation) =>
          save(cancellation, (current) => ({
            ...changeWorkspacePreferences(current, changes),
            ...opacityIntents(),
          })),
        true
      )
    },
    async updateWindowOpacity(choice) {
      latestOpacity = choice
      await enqueue(
        (cancellation) => save(cancellation, (current) => ({ ...current, windowOpacity: choice })),
        true
      )
    },
    async updateWindowTransparency(value) {
      latestTransparency = normalizeWindowTransparency(value)
      await enqueue(
        (cancellation) =>
          save(cancellation, (current) => ({ ...current, windowTransparency: value })),
        true
      )
    },
    async updateWindowGlass(value) {
      latestGlass = normalizeWindowGlass(value)
      await enqueue(
        (cancellation) => save(cancellation, (current) => ({ ...current, windowGlass: value })),
        true
      )
    },
  })
}
