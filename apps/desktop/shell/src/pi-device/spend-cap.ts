// The workspace spend cap the Pi host enforces on this machine (Settings › Octy › Who pays). The
// person may pick one of a few presets per workspace; the host refuses a turn that would take the
// workspace past it (`PI_LEAD_SPEND_CAP_REACHED`). Until then there is no cap. The choice is one
// small file in the data directory, read on every reconcile, so a change restarts the host with the
// new cap. A second copy beside it (`.last`) stands in when the file is damaged or cannot be read, so
// the cap the person set stays in force; with no copy there is no cap. Either way the window says so.
// A damaged file is set aside before a new choice is saved. No choice is saved over a file that cannot
// be read just now or over a newer version's.
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { isRecord } from '../is-record'
import { isNewerFormat, readSaved, setAsideUnusable } from '../set-aside'
import {
  OCTY_DEFAULT_SPEND_CAP_USD,
  OCTY_SPEND_ALERT_SHARE,
  isOctySpendCap,
  type OctySpendCapUsd,
} from '../../../../../packages/types/src/octy-spend-cap'

/** The alert for a cap, in dollars with at most six decimals (the host counts microdollars). */
export function piHostSpendAlertUsd(capUsd: string): string {
  const micro = Math.round(Number(capUsd) * 1_000_000 * OCTY_SPEND_ALERT_SHARE)
  return String(micro / 1_000_000)
}

/** Where the caps are kept. */
export function piHostSpendCapPath(dataDir: string): string {
  return join(dataDir, 'pi-device', 'spend-cap.json')
}

export type PiHostSpendCaps = Readonly<{
  /** The workspace's pick, or no cap. */
  capUsd: (workspaceId: string) => OctySpendCapUsd
  setCapUsd: (workspaceId: string, capUsd: OctySpendCapUsd) => void
  /**
   * What stands in for a file that is damaged or cannot be read: the last caps set, or the default
   * when no copy of them is there either. Undefined when the file is fine.
   */
  standIn: () => 'last' | 'default' | undefined
}>

type SavedCaps = Record<string, unknown> & { workspaces: object }

const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/

const serialize = (value: object): string => `${JSON.stringify(value, null, 2)}\n`

/** A saved file's caps; undefined when the file is damaged. */
const parse = (text: string): SavedCaps | undefined => {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) && isRecord(value.workspaces)
      ? { ...value, workspaces: value.workspaces }
      : undefined
  } catch {
    return undefined
  }
}

const write = (target: string, text: string) =>
  writeFileDurably(target, text, { mode: 0o600, directoryMode: 0o700 })

const capsOf = (value: SavedCaps | undefined): Record<string, OctySpendCapUsd> =>
  Object.fromEntries(
    Object.entries(value?.workspaces ?? {}).filter(
      (entry): entry is [string, OctySpendCapUsd] =>
        WORKSPACE_ID.test(entry[0]) && isOctySpendCap(entry[1])
    )
  )

export function createPiHostSpendCaps(path: string): PiHostSpendCaps {
  let cached: Record<string, OctySpendCapUsd> | undefined
  const copyPath = `${path}.last`
  /**
   * What is saved, with any choice this version does not know; undefined when it is damaged. Throws
   * when the file is there but cannot be read.
   */
  const saved = (): SavedCaps | undefined => {
    const text = readSaved(path)
    // A stop between setting a damaged file aside and saving the new one leaves only the copy.
    return text === undefined ? (copied() ?? { version: 1, workspaces: {} }) : parse(text)
  }
  const copied = (): SavedCaps | undefined => {
    try {
      const text = readSaved(copyPath)
      return text === undefined ? undefined : parse(text)
    } catch {
      return undefined
    }
  }
  /** Keeps the copy equal to the file. An older copy would bring back an older cap, so it goes. */
  const keepCopy = (text: string) => {
    try {
      if (readSaved(copyPath) === text) return
    } catch {
      // Written again below.
    }
    try {
      write(copyPath, text)
    } catch {
      try {
        rmSync(copyPath, { force: true })
      } catch {
        // The file itself is saved; only the copy is behind.
      }
    }
  }
  const read = (): Record<string, OctySpendCapUsd> => {
    const current = saved()
    // A file saved before there was a copy gets one the first time it is read.
    if (current && current.version === 1 && Object.keys(current.workspaces).length > 0)
      keepCopy(serialize(current))
    return capsOf(current ?? copied())
  }
  return {
    capUsd(workspaceId) {
      try {
        cached ??= read()
      } catch {
        // Read again next time: the copy stands in only until the file can be read.
        return capsOf(copied())[workspaceId] ?? OCTY_DEFAULT_SPEND_CAP_USD
      }
      return cached[workspaceId] ?? OCTY_DEFAULT_SPEND_CAP_USD
    },
    setCapUsd(workspaceId, capUsd) {
      if (!WORKSPACE_ID.test(workspaceId) || !isOctySpendCap(capUsd))
        throw new Error('PI_HOST_SPEND_CAP_INVALID')
      const current = saved()
      if (isNewerFormat(current?.version, 1)) throw new Error('PI_HOST_SPEND_CAP_UNAVAILABLE')
      const base = current ?? copied()
      if (!current) setAsideUnusable(path)
      const next = serialize({
        version: 1,
        ...base,
        workspaces: { ...base?.workspaces, [workspaceId]: capUsd },
      })
      write(path, next)
      keepCopy(next)
      cached = { ...(cached ?? read()), [workspaceId]: capUsd }
    },
    standIn() {
      try {
        if (saved()) return undefined
      } catch {
        // There, but it cannot be read just now.
      }
      return copied() ? 'last' : 'default'
    },
  }
}
