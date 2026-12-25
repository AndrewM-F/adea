// The CLI harnesses this machine has, for the bottom toolbar's launch menu.
// Picking one types its command at the shell prompt, so it runs in the same
// terminal like any command the person types. A refused or failed read lists
// nothing; a terminal whose session runs no harnesses (a Sandbox session) says
// so instead of listing the host's.
import { createEffect, createSignal, type Accessor } from 'solid-js'
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_harness_inventory } from '@adea-ai/types/dev-runtime-operation-metadata'
import { SANDBOX_UNAVAILABLE_LABEL } from '@adea-ai/types/session-execution-routing'

import { buildDevCommandFromMetadata } from '../browser/command-core'
import {
  harnessCommand,
  launchAdditionsTable,
  NO_LAUNCH_ADDITIONS,
  readLaunchDefaults,
  type LaunchAdditionsTable,
} from './launch-defaults'

export type LaunchableHarness = Readonly<{ id: string; name: string; command: string }>

type InventoryEntry = Readonly<{
  family?: unknown
  displayName?: unknown
  executableIdentity?: unknown
  executableLabel?: unknown
}>

/**
 * The harness's own file when discovery found it outside PATH, as it does right after an install
 * (Claude Code's installer uses ~/.local/bin, which a shell opened before it may not search). Not
 * on Windows, whose shells do not run a quoted path as a command.
 */
function executableOffPath(item: InventoryEntry): string | undefined {
  const { executableIdentity: file, executableLabel: label } = item
  if (typeof file !== 'string' || typeof label !== 'string') return undefined
  return file.startsWith('/') && !label.endsWith('(path)') ? file : undefined
}

/**
 * One row per installed family with a known command, in the order the host lists them. Every
 * installation the inventory lists counts, as Settings › Harnesses counts it: eligibility (sign-in
 * verified, health checked) decides whether ADEA may start a structured run, not whether the
 * command can be typed here. A Pi whose sign-in ADEA cannot verify read Installed in Settings and
 * was offered under Install in this menu.
 */
export function launchableHarnesses(
  items: readonly InventoryEntry[],
  additions: LaunchAdditionsTable = NO_LAUNCH_ADDITIONS,
  /** The shell the command is typed in. */
  shell?: string
): LaunchableHarness[] {
  const seen = new Set<string>()
  const harnesses: LaunchableHarness[] = []
  for (const item of items) {
    if (typeof item.family !== 'string' || seen.has(item.family)) continue
    const command = harnessCommand(item.family, additions, shell, executableOffPath(item))
    if (!command) continue
    seen.add(item.family)
    harnesses.push({
      id: item.family,
      name:
        typeof item.displayName === 'string'
          ? item.displayName
          : (harnessCommand(item.family) ?? command),
      command,
    })
  }
  return harnesses
}

/** Thrown by a harness list read whose terminal runs no harnesses: its message is the label. */
export class HarnessesUnavailable extends Error {
  constructor(label: string) {
    super(label)
    this.name = 'HarnessesUnavailable'
  }
}

export async function listLaunchableHarnesses(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  shell?: string | undefined
}): Promise<readonly LaunchableHarness[]> {
  try {
    // The launch defaults are read beside the list: each command carries the person's flags.
    const [reply, defaults] = await Promise.all([
      options.execute(
        buildDevCommandFromMetadata(devOperationMetadataFor_dev_harness_inventory, {
          scope: options.scope,
          body: {},
        })
      ),
      readLaunchDefaults(options),
    ])
    if (!reply.ok) {
      if (reply.error.message === SANDBOX_UNAVAILABLE_LABEL)
        throw new HarnessesUnavailable(SANDBOX_UNAVAILABLE_LABEL)
      return []
    }
    const items = (reply.value as { items?: unknown }).items
    return Array.isArray(items)
      ? launchableHarnesses(
          items as InventoryEntry[],
          defaults ? launchAdditionsTable(defaults) : NO_LAUNCH_ADDITIONS,
          options.shell
        )
      : []
  } catch (error) {
    if (error instanceof HarnessesUnavailable) throw error
    return []
  }
}

/** Waits before asking again after an empty answer, which is often a host still starting up. */
const EMPTY_RETRY_DELAYS_MS = [400, 1200] as const

/**
 * This machine's CLI agents, loaded each time a menu opens. Plain signals, not a resource: a
 * resource read under the terminal's Loading boundary swapped the whole terminal for its
 * "Loading terminal…" fallback while the list loaded, so opening the menu flashed the terminal.
 *
 * A failed or refused read answers an empty list, and right after launch the host can answer
 * that way before it is ready. So an empty answer is asked again twice while the menu stays
 * open, the menu keeps saying it is looking meanwhile, and the agents an earlier read found stay
 * listed until a read confirms there are none.
 */
export function createHarnessList(
  open: Accessor<boolean>,
  list: Accessor<(() => Promise<readonly LaunchableHarness[]>) | undefined>,
  retryDelaysMs: readonly number[] = EMPTY_RETRY_DELAYS_MS
): {
  harnesses: Accessor<readonly LaunchableHarness[] | undefined>
  loading: Accessor<boolean>
  /** Set when this terminal runs no harnesses: the label the menu shows instead of a list. */
  unavailable: Accessor<string | undefined>
} {
  const [harnesses, setHarnesses] = createSignal<readonly LaunchableHarness[]>()
  const [loading, setLoading] = createSignal(false)
  const [unavailable, setUnavailable] = createSignal<string>()
  let request = 0
  createEffect(
    () => ({ load: list(), isOpen: open() }),
    ({ load, isOpen }) => {
      if (!isOpen || !load) return
      const current = ++request
      let timer: ReturnType<typeof setTimeout> | undefined
      const attempt = (tries: number) => {
        void load()
          .then(
            (items) => {
              if (current === request) setUnavailable(undefined)
              return items
            },
            (error: unknown) => {
              // A refusal is the answer, not a host still starting: no retry, nothing listed.
              if (error instanceof HarnessesUnavailable && current === request) {
                setUnavailable(error.message)
                return null
              }
              return [] as readonly LaunchableHarness[]
            }
          )
          .then((items) => {
            if (current !== request) return
            if (items === null) {
              setHarnesses([])
              setLoading(false)
              return
            }
            if (items.length === 0 && tries < retryDelaysMs.length) {
              timer = setTimeout(() => {
                if (current === request && open()) attempt(tries + 1)
              }, retryDelaysMs[tries])
              return
            }
            setHarnesses(items)
            setLoading(false)
          })
      }
      setLoading(true)
      attempt(0)
      return () => clearTimeout(timer)
    }
  )
  return {
    harnesses,
    // Before the first answer the menu says it is looking, not that there are none.
    loading: () => loading() || (open() && harnesses() === undefined && list() !== undefined),
    unavailable,
  }
}
