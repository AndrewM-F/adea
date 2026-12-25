// The workspace spend cap the Pi host enforces on this machine (Settings › Octy › Who pays). The
// person picks one of a few presets per workspace; the host refuses a lead whose ceiling would take
// the workspace past it (`PI_LEAD_SPEND_CAP_REACHED`). The choice is one small file in the data
// directory, read on every reconcile, so a change restarts the host with the new cap. A damaged file
// counts as the default, and is set aside before a new choice is saved. One that cannot be read just
// now counts as the default until it can, and no choice is saved over it or over a newer version's.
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
  /** The workspace's cap: its pick, or the default. */
  capUsd: (workspaceId: string) => OctySpendCapUsd
  setCapUsd: (workspaceId: string, capUsd: OctySpendCapUsd) => void
}>

const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/

export function createPiHostSpendCaps(path: string): PiHostSpendCaps {
  let cached: Record<string, OctySpendCapUsd> | undefined
  /**
   * What is saved, with any choice this version does not know; undefined when it is damaged. Throws
   * when the file is there but cannot be read.
   */
  const saved = (): (Record<string, unknown> & { workspaces: object }) | undefined => {
    const text = readSaved(path)
    if (text === undefined) return { version: 1, workspaces: {} }
    try {
      const value: unknown = JSON.parse(text)
      return isRecord(value) && isRecord(value.workspaces)
        ? { ...value, workspaces: value.workspaces }
        : undefined
    } catch {
      return undefined
    }
  }
  const read = (): Record<string, OctySpendCapUsd> =>
    Object.fromEntries(
      Object.entries(saved()?.workspaces ?? {}).filter(
        (entry): entry is [string, OctySpendCapUsd] =>
          WORKSPACE_ID.test(entry[0]) && isOctySpendCap(entry[1])
      )
    )
  return {
    capUsd(workspaceId) {
      try {
        cached ??= read()
      } catch {
        // Read again next time: the default stands in only until the file can be read.
      }
      return cached?.[workspaceId] ?? OCTY_DEFAULT_SPEND_CAP_USD
    },
    setCapUsd(workspaceId, capUsd) {
      if (!WORKSPACE_ID.test(workspaceId) || !isOctySpendCap(capUsd))
        throw new Error('PI_HOST_SPEND_CAP_INVALID')
      const current = saved()
      if (isNewerFormat(current?.version, 1)) throw new Error('PI_HOST_SPEND_CAP_UNAVAILABLE')
      if (!current) setAsideUnusable(path)
      const next = {
        version: 1,
        ...current,
        workspaces: { ...current?.workspaces, [workspaceId]: capUsd },
      }
      writeFileDurably(path, `${JSON.stringify(next, null, 2)}\n`, {
        mode: 0o600,
        directoryMode: 0o700,
      })
      cached = { ...(cached ?? read()), [workspaceId]: capUsd }
    },
  }
}
