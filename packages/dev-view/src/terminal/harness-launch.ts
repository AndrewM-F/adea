// The CLI harnesses this machine has, for the bottom toolbar's launch menu.
// Picking one types its command at the shell prompt, so it runs in the same
// terminal like any command the person types. A refused or failed read lists
// nothing.
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_harness_inventory } from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from '../browser/command-core'
import { harnessCommand } from './agents'

export type LaunchableHarness = Readonly<{ id: string; name: string; command: string }>

type InventoryEntry = Readonly<{
  family?: unknown
  displayName?: unknown
  eligibility?: Readonly<{ eligible?: unknown }>
}>

/** One row per installed family with a known command, in the order the host lists them. */
export function launchableHarnesses(items: readonly InventoryEntry[]): LaunchableHarness[] {
  const seen = new Set<string>()
  const harnesses: LaunchableHarness[] = []
  for (const item of items) {
    if (typeof item.family !== 'string' || seen.has(item.family)) continue
    if (item.eligibility?.eligible === false) continue
    const command = harnessCommand(item.family)
    if (!command) continue
    seen.add(item.family)
    harnesses.push({
      id: item.family,
      name: typeof item.displayName === 'string' ? item.displayName : command,
      command,
    })
  }
  return harnesses
}

export async function listLaunchableHarnesses(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
}): Promise<readonly LaunchableHarness[]> {
  try {
    const reply = await options.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_harness_inventory, {
        scope: options.scope,
        body: {},
      })
    )
    if (!reply.ok) return []
    const items = (reply.value as { items?: unknown }).items
    return Array.isArray(items) ? launchableHarnesses(items as InventoryEntry[]) : []
  } catch {
    return []
  }
}
