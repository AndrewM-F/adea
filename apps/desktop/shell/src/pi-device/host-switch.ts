// Whether the person lets this machine run its Pi host (Settings › Machines › Octy). On unless they
// turned it off; the choice is one small file in the data directory, so it outlives a restart and
// a host that is off never starts at boot. A file that cannot be read counts as on: the host is how
// Octy answers on this machine, and a damaged switch should not silently take it away.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'

/** Where the switch is kept. */
export function piHostSwitchPath(dataDir: string): string {
  return join(dataDir, 'pi-device', 'host-switch.json')
}

export type PiHostSwitch = Readonly<{
  enabled: () => boolean
  setEnabled: (enabled: boolean) => void
}>

export function createPiHostSwitch(path: string): PiHostSwitch {
  let cached: boolean | undefined
  const read = (): boolean => {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as { enabled?: unknown } | null
      return value?.enabled !== false
    } catch {
      return true
    }
  }
  return {
    enabled() {
      cached ??= read()
      return cached
    },
    setEnabled(enabled) {
      writeFileDurably(path, `${JSON.stringify({ version: 1, enabled }, null, 2)}\n`, {
        mode: 0o600,
        directoryMode: 0o700,
      })
      cached = enabled
    },
  }
}
