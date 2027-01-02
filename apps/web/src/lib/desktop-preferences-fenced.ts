import {
  isWindowOpacityChoice,
  normalizeWindowGlass,
  normalizeWindowTransparency,
  type WindowOpacityChoice,
} from '@adea-ai/workspace-ui/window-opacity'
import type {
  WorkspacePreferences,
  WorkspacePreferencesChange,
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
const unsupportedValue = Symbol('unsupported preference value')
type JsonComparison = boolean | typeof unsupportedValue
const isPlainJsonObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null) && !Object.hasOwn(value, 'toJSON')
}
const isPlainJsonArray = (value: unknown): value is unknown[] => {
  if (!Array.isArray(value)) return false
  return Object.getPrototypeOf(value) === Array.prototype && !Object.hasOwn(value, 'toJSON')
}
const isUnsupportedNested = (value: unknown): boolean =>
  value === undefined ||
  typeof value === 'function' ||
  typeof value === 'symbol' ||
  typeof value === 'bigint'
/** JSON.stringify equality without serializing plain preference data. */
function compareJson(left: unknown, right: unknown): JsonComparison {
  if (left === right) return typeof left === 'bigint' ? unsupportedValue : true
  if (typeof left === 'number' && !Number.isFinite(left)) left = null
  if (typeof right === 'number' && !Number.isFinite(right)) right = null
  if (left === right) return true
  if (left === undefined || right === undefined) {
    const other = left === undefined ? right : left
    if (other === undefined) return true
    if (
      other === null ||
      typeof other === 'string' ||
      typeof other === 'boolean' ||
      typeof other === 'number'
    )
      return false
    if (isPlainJsonObject(other) || isPlainJsonArray(other)) return false
    return unsupportedValue
  }
  if (left === null) {
    if (typeof right === 'string' || typeof right === 'boolean' || typeof right === 'number')
      return false
    if (isPlainJsonObject(right) || isPlainJsonArray(right)) return false
    return unsupportedValue
  }
  if (right === null) return compareJson(right, left)
  if (typeof left !== 'object') {
    if (typeof left === 'string' || typeof left === 'boolean' || typeof left === 'number') {
      if (typeof right === 'string' || typeof right === 'boolean' || typeof right === 'number')
        return false
      if (isPlainJsonObject(right) || isPlainJsonArray(right)) return false
    }
    return unsupportedValue
  }
  if (typeof right !== 'object') {
    if (typeof right === 'string' || typeof right === 'boolean' || typeof right === 'number') {
      if (isPlainJsonObject(left) || isPlainJsonArray(left)) return false
    }
    return unsupportedValue
  }
  if (Array.isArray(left)) {
    if (!isPlainJsonArray(left)) return unsupportedValue
    if (!Array.isArray(right)) return isPlainJsonObject(right) ? false : unsupportedValue
    if (!isPlainJsonArray(right)) return unsupportedValue
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!Object.hasOwn(left, index) || !Object.hasOwn(right, index)) return unsupportedValue
      const leftValue = left[index]
      const rightValue = right[index]
      if (isUnsupportedNested(leftValue) || isUnsupportedNested(rightValue)) return unsupportedValue
      const equal = compareJson(leftValue, rightValue)
      if (equal !== true) return equal
    }
    return true
  }
  if (Array.isArray(right)) {
    if (!isPlainJsonObject(left) || !isPlainJsonArray(right)) return unsupportedValue
    return false
  }
  return unsupportedValue
}
const sameValue = (left: unknown, right: unknown): boolean => {
  const result = compareJson(left, right)
  return result === unsupportedValue ? JSON.stringify(left) === JSON.stringify(right) : result
}
const rememberedPreferences = new WeakSet<object>()
const rememberNormalized = <T extends WorkspacePreferences>(preferences: T): T => {
  rememberedPreferences.add(preferences)
  return preferences
}
const normalizeStoredPreferences = (value: unknown): WorkspacePreferences =>
  rememberNormalized(normalizeWorkspacePreferences(value))
const normalizeInputPreferences = (value: WorkspacePreferences): WorkspacePreferences =>
  value !== null && typeof value === 'object' && rememberedPreferences.has(value)
    ? value
    : rememberNormalized(normalizeWorkspacePreferences(value))
const freezeNormalized = (preferences: WorkspacePreferences): WorkspacePreferences =>
  rememberNormalized(Object.freeze(preferences))
const normalizedOpacityChoice = (value: unknown): WindowOpacityChoice =>
  isWindowOpacityChoice(value) ? value : 'system'
const emptyUnread: Record<string, unknown> = Object.freeze(
  Object.create(null) as Record<string, unknown>
)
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

function snapshotRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid desktop preferences snapshot')
  const record = value as Record<string, unknown>
  if (typeof record.revision !== 'string' || !record.revision)
    throw new Error('Invalid desktop preferences revision')
  return record
}

function unreadOf(saved: unknown, preferences: WorkspacePreferences): Record<string, unknown> {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return emptyUnread
  const record = saved as Record<string, unknown>
  let unread: Record<string, unknown> | undefined
  for (const key of Object.keys(record)) {
    if (key === 'version') continue
    const kept = record[key]
    if (sameValue(kept, preferences[key as PreferenceKey])) continue
    unread ??= Object.create(null) as Record<string, unknown>
    unread[key] = kept
  }
  return unread ?? emptyUnread
}

function parseSnapshot(value: unknown): Snapshot {
  const record = snapshotRecord(value)
  const preferences = normalizeStoredPreferences(record.preferences)
  return {
    revision: record.revision as string,
    preferences,
    unread: unreadOf(record.preferences, preferences),
  }
}

function snapshotPreferences(value: unknown): WorkspacePreferences {
  const record = snapshotRecord(value)
  return normalizeStoredPreferences(record.preferences)
}

/** `next` as it is saved over `current`: with everything unread that it did not change. */
function withUnread(current: Snapshot, next: WorkspacePreferences): WorkspacePreferences {
  const keys = Object.keys(current.unread)
  if (keys.length === 0) return next
  let kept: Record<string, unknown> | undefined
  for (const key of keys) {
    if (!sameValue(next[key as PreferenceKey], current.preferences[key as PreferenceKey])) continue
    kept ??= Object.create(null) as Record<string, unknown>
    kept[key] = current.unread[key]
  }
  return kept ? ({ ...next, ...kept } as WorkspacePreferences) : next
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
  // Once stored, the saved value rules: another window may have changed it since.
  const retireStoredIntents = (stored: WorkspacePreferences) => {
    if (latestOpacity === stored.windowOpacity) latestOpacity = undefined
    if (latestTransparency === stored.windowTransparency) latestTransparency = undefined
    if (latestGlass === stored.windowGlass) latestGlass = undefined
  }
  let needsFence = false

  const fence = async (cancellation: Cancellation) => {
    snapshotRecord(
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

  const requestSnapshot = (cancellation: Cancellation) =>
    wait(
      Promise.resolve().then(() => request('desktop_preferences_snapshot')),
      cancellation
    )
  const read = async (cancellation: Cancellation) =>
    parseSnapshot(await requestSnapshot(cancellation))

  const updatePreferences = (
    current: WorkspacePreferences,
    changes: WorkspacePreferencesChange
  ): WorkspacePreferences => {
    const hasOpacity = latestOpacity !== undefined
    const hasTransparency = latestTransparency !== undefined
    const hasGlass = latestGlass !== undefined
    const hasIntents = hasOpacity || hasTransparency || hasGlass
    if (Object.keys(changes).length === 0) {
      if (!hasIntents) return current
      return freezeNormalized({
        ...current,
        ...(hasOpacity ? { windowOpacity: normalizedOpacityChoice(latestOpacity) } : {}),
        ...(hasTransparency ? { windowTransparency: latestTransparency } : {}),
        ...(hasGlass ? { windowGlass: latestGlass } : {}),
      })
    }
    const agentChanges = changes.agentNotifications
    if (agentChanges != null && Object.keys(agentChanges).length > 0) {
      const merged = changeWorkspacePreferences(current, changes)
      return rememberNormalized(
        normalizeWorkspacePreferences(
          hasIntents
            ? {
                ...merged,
                ...(hasOpacity ? { windowOpacity: normalizedOpacityChoice(latestOpacity) } : {}),
                ...(hasTransparency ? { windowTransparency: latestTransparency } : {}),
                ...(hasGlass ? { windowGlass: latestGlass } : {}),
              }
            : merged
        )
      )
    }
    const changesQuietHours = changes.quietHours !== undefined
    const base = normalizeWorkspacePreferences({
      ...current,
      ...changes,
      quietHours: changesQuietHours ? { ...current.quietHours, ...changes.quietHours } : undefined,
      agentNotifications: undefined,
    })
    return freezeNormalized({
      ...base,
      quietHours: changesQuietHours ? base.quietHours : current.quietHours,
      agentNotifications: current.agentNotifications,
      ...(hasOpacity ? { windowOpacity: normalizedOpacityChoice(latestOpacity) } : {}),
      ...(hasTransparency ? { windowTransparency: latestTransparency } : {}),
      ...(hasGlass ? { windowGlass: latestGlass } : {}),
    })
  }

  const save = async (
    cancellation: Cancellation,
    makeNext: (current: WorkspacePreferences) => WorkspacePreferences
  ): Promise<WorkspacePreferences> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      cancellation.dispatched = false
      const current = await read(cancellation)
      const next = makeNext(current.preferences)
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
    load: () =>
      enqueue(
        async (cancellation) => snapshotPreferences(await requestSnapshot(cancellation)),
        false
      ),
    save(preferences) {
      const input = normalizeInputPreferences(preferences)
      return enqueue(
        (cancellation) =>
          save(cancellation, (current) =>
            freezeNormalized({
              ...input,
              windowOpacity:
                latestOpacity === undefined
                  ? current.windowOpacity
                  : normalizedOpacityChoice(latestOpacity),
              windowTransparency:
                latestTransparency === undefined ? current.windowTransparency : latestTransparency,
              windowGlass: latestGlass === undefined ? current.windowGlass : latestGlass,
            })
          ),
        true
      )
    },
    update(patch) {
      const changes = { ...patch }
      return enqueue(
        (cancellation) => save(cancellation, (current) => updatePreferences(current, changes)),
        true
      )
    },
    async updateWindowOpacity(choice) {
      latestOpacity = choice
      await enqueue(
        (cancellation) =>
          save(cancellation, (current) =>
            freezeNormalized({ ...current, windowOpacity: normalizedOpacityChoice(choice) })
          ),
        true
      )
    },
    async updateWindowTransparency(value) {
      const transparency = normalizeWindowTransparency(value)
      latestTransparency = transparency
      await enqueue(
        (cancellation) =>
          save(cancellation, (current) =>
            freezeNormalized({ ...current, windowTransparency: transparency })
          ),
        true
      )
    },
    async updateWindowGlass(value) {
      const glass = normalizeWindowGlass(value)
      latestGlass = glass
      await enqueue(
        (cancellation) =>
          save(cancellation, (current) => freezeNormalized({ ...current, windowGlass: glass })),
        true
      )
    },
  })
}
