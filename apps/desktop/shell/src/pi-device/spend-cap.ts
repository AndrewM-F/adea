// The workspace spend cap the Pi host enforces on this machine (Settings › Octy › Who pays). The
// person may pick one of a few presets per workspace; the host refuses a turn that would take the
// workspace past it (`PI_LEAD_SPEND_CAP_REACHED`). Until then there is no cap. The choice is one
// small file in the data directory, read on every reconcile, so a change restarts the host with the
// new cap. A file that cannot be read counts as the default.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'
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
}>

const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/

export function createPiHostSpendCaps(path: string): PiHostSpendCaps {
  let cached: Record<string, OctySpendCapUsd> | undefined
  const read = (): Record<string, OctySpendCapUsd> => {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as { workspaces?: unknown } | null
      const workspaces = value?.workspaces
      if (typeof workspaces !== 'object' || workspaces === null) return {}
      return Object.fromEntries(
        Object.entries(workspaces).filter(
          (entry): entry is [string, OctySpendCapUsd] =>
            WORKSPACE_ID.test(entry[0]) && isOctySpendCap(entry[1])
        )
      )
    } catch {
      return {}
    }
  }
  return {
    capUsd(workspaceId) {
      cached ??= read()
      return cached[workspaceId] ?? OCTY_DEFAULT_SPEND_CAP_USD
    },
    setCapUsd(workspaceId, capUsd) {
      if (!WORKSPACE_ID.test(workspaceId) || !isOctySpendCap(capUsd))
        throw new Error('PI_HOST_SPEND_CAP_INVALID')
      const next = { ...(cached ?? read()), [workspaceId]: capUsd }
      writeFileDurably(path, `${JSON.stringify({ version: 1, workspaces: next }, null, 2)}\n`, {
        mode: 0o600,
        directoryMode: 0o700,
      })
      cached = next
    },
  }
}
