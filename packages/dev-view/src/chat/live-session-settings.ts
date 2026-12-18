// What a live harness run is known to run on (its model and reasoning level), shared between the
// ADEA windows showing it (adea#404). The host replays only a session's newest events to a stream
// that opens, so a pop-out opened late in a conversation may never see the `run.settings_observed`
// or the pick the main window saw: without this it showed the harness's default ("Claude Code
// default · High") while the main window showed what the session really runs on. Each window
// writes what it knows; another window uses it only when it knows nothing newer itself.
const PREFIX = 'adea:dev-live-settings:v1:'
/** The most runs remembered; the oldest go first. */
export const MAX_SHARED_LIVE_SETTINGS = 50

export type SharedLiveSettings = Readonly<{ modelId?: string; effort?: string }>

type Stored = SharedLiveSettings & Readonly<{ at: number }>

type SettingsStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

function browserStorage(): SettingsStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

function parse(raw: string | null): Stored | undefined {
  if (raw === null) return undefined
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    const modelId = typeof value.modelId === 'string' ? value.modelId : undefined
    const effort = typeof value.effort === 'string' ? value.effort : undefined
    if (modelId === undefined && effort === undefined) return undefined
    return {
      ...(modelId !== undefined ? { modelId } : {}),
      ...(effort !== undefined ? { effort } : {}),
      at: typeof value.at === 'number' ? value.at : 0,
    }
  } catch {
    return undefined
  }
}

/** The storage key of a run's shared settings. */
export function liveSettingsKey(harnessRunId: string): string {
  return `${PREFIX}${encodeURIComponent(harnessRunId)}`
}

/** What another window last knew the run to run on, if anything. */
export function readSharedLiveSettings(
  harnessRunId: string,
  storage: SettingsStorage | undefined = browserStorage()
): SharedLiveSettings | undefined {
  try {
    const stored = parse(storage?.getItem(liveSettingsKey(harnessRunId)) ?? null)
    if (!stored) return undefined
    const { at: _at, ...settings } = stored
    return settings
  } catch {
    return undefined
  }
}

/** Shares what this window knows the run runs on; an unchanged entry is not written again. */
export function writeSharedLiveSettings(
  harnessRunId: string,
  settings: SharedLiveSettings,
  storage: SettingsStorage | undefined = browserStorage(),
  now: () => number = Date.now
): void {
  if (!storage || (settings.modelId === undefined && settings.effort === undefined)) return
  const key = liveSettingsKey(harnessRunId)
  try {
    const known = parse(storage.getItem(key))
    // A window that knows only one of the two keeps what another window shared of the other.
    const modelId = settings.modelId ?? known?.modelId
    const effort = settings.effort ?? known?.effort
    if (known && known.modelId === modelId && known.effort === effort) return
    storage.setItem(
      key,
      JSON.stringify({
        ...(modelId !== undefined ? { modelId } : {}),
        ...(effort !== undefined ? { effort } : {}),
        at: now(),
      })
    )
    if (known) return
    const entries: { key: string; at: number }[] = []
    for (let index = 0; index < storage.length; index += 1) {
      const name = storage.key(index)
      if (name === null || !name.startsWith(PREFIX)) continue
      entries.push({ key: name, at: parse(storage.getItem(name))?.at ?? 0 })
    }
    entries.sort((left, right) => left.at - right.at)
    for (const entry of entries.slice(0, Math.max(0, entries.length - MAX_SHARED_LIVE_SETTINGS)))
      storage.removeItem(entry.key)
  } catch {
    // Storage refused (quota, blocked): the settings stay in this window only.
  }
}
