// The sandbox choices a person makes in Settings › Machines › Execution, as the renderer saves them
// in `desktop-state/preferences.json`: how a new sandbox gets the code, and which harnesses every
// sandbox has. Read at each sandbox start, so a change applies to the next session.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  DEFAULT_SANDBOX_HARNESSES,
  isSandboxHarnessId,
  isSandboxSource,
  sandboxKitsFor,
  type SandboxSource,
} from '../../../../../../../packages/types/src/sandbox-session'

function saved(dataDir: string): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(
      readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8')
    )
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Settings › Machines › Execution › Sandbox code; `clone` until one is chosen. */
export function readSandboxSource(dataDir: string): SandboxSource {
  const value = saved(dataDir).sandboxSource
  return isSandboxSource(value) ? value : 'clone'
}

/** Settings › Machines › Execution › Sandbox agents, as the kits a new sandbox is made with. */
export function readSandboxKits(dataDir: string): readonly string[] {
  const value = saved(dataDir).sandboxHarnesses
  const chosen = Array.isArray(value)
    ? value.filter((id): id is string => isSandboxHarnessId(id))
    : DEFAULT_SANDBOX_HARNESSES
  return sandboxKitsFor(chosen).kits
}
