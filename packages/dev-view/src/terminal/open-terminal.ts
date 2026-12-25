// Creating and ending runtime terminals from the Dev View. Loaded on first use
// (it ships with the terminal pane chunk) so the command builders, shell
// profiles and toolbar preferences stay out of the Dev View shell.
import type {
  DevCommand,
  DevErrorCode,
  DevReply,
  Scope,
  TerminalRecord,
} from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_terminal_create,
  devOperationMetadataFor_dev_terminal_terminate,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from '../browser/command-core'
import { reportTerminalAgent } from './running-agents'
import { resolveSelectedTerminal } from './selected-terminal'
import { cachedShellProfiles, listShellProfiles } from './shell-profiles'
import { resolveDefaultShellProfileId, toolbarPreferences } from './toolbar-preferences'

/**
 * End one runtime terminal instance: revalidate the exact record (the
 * terminate command binds its generation), then issue the privileged
 * `dev.terminal.terminate` with an explicit confirmation id. Resolves false
 * without issuing anything when the record can no longer be verified.
 */
export async function terminateSessionTerminal(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  runtimeSessionId: string
  worktreeId: string
  terminalId: string
  /** Pins an already confirmed terminal generation, even if the process changes during the read. */
  expectedGeneration?: number
  /**
   * Asked after the record is read and right before the terminate is sent. A cleanup decided
   * earlier answers false when the terminal has a pane again, and nothing is issued.
   */
  stillWanted?: () => boolean
}): Promise<boolean> {
  const resolved = await resolveSelectedTerminal({
    execute: options.execute,
    scope: options.scope,
    selection: {
      runtimeSessionId: options.runtimeSessionId,
      worktreeId: options.worktreeId,
      terminalId: options.terminalId,
    },
  })
  if (resolved.status !== 'ready') return false
  if (
    options.expectedGeneration !== undefined &&
    resolved.terminal.generation !== options.expectedGeneration
  )
    return false
  if (options.stillWanted && !options.stillWanted()) return false
  const terminal = resolved.terminal
  const command = buildDevCommandFromMetadata(devOperationMetadataFor_dev_terminal_terminate, {
    scope: options.scope,
    body: {
      terminalId: terminal.id,
      expectedGeneration: terminal.generation,
      confirmationId: `close-${terminal.id}-${terminal.generation}`,
    },
    resource: { kind: 'terminal', id: terminal.id, generation: terminal.generation },
  })
  try {
    const reply = await options.execute(command)
    // An ended terminal runs no agent: a session tab stops showing its mark.
    if (reply.ok) reportTerminalAgent(terminal.id, undefined)
    return reply.ok
  } catch {
    return false
  }
}

/**
 * Create a fresh terminal instance for the selected session's worktree. The
 * standard first-unbound binding cannot resurrect a terminated primary (its
 * projected id fails resolution), so the new-terminal action binds the
 * created record explicitly on the leaf.
 */
export async function createSessionTerminal(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  runtimeSessionId: string
  worktreeId: string
  /** A host-advertised shell profile; absent starts the host default. */
  shellProfileId?: string
}): Promise<
  | Readonly<{ status: 'ready'; terminal: TerminalRecord }>
  | Readonly<{ status: 'unavailable'; reason: DevErrorCode; message?: string }>
> {
  const command = buildDevCommandFromMetadata(devOperationMetadataFor_dev_terminal_create, {
    scope: options.scope,
    body: {
      runtimeSessionId: options.runtimeSessionId,
      worktreeId: options.worktreeId,
      cols: 80,
      rows: 24,
      ...(options.shellProfileId !== undefined ? { shellProfileId: options.shellProfileId } : {}),
      // Adea view clears the shell's prompt so Adea's prompt chips stand in for it; Shell view keeps PS1.
      promptMode: toolbarPreferences().view,
    },
  })
  try {
    const reply = await options.execute(command)
    // The runtime's own reason ("Project folder is missing: <path>") is kept, so the refusal shown
    // to the person says what to fix instead of a generic "could not open".
    if (!reply.ok)
      return reply.error.message
        ? { status: 'unavailable', reason: reply.error.code, message: reply.error.message }
        : { status: 'unavailable', reason: reply.error.code }
    const terminal = reply.value as TerminalRecord
    if (
      !terminal ||
      typeof terminal.id !== 'string' ||
      terminal.id.length === 0 ||
      !Number.isSafeInteger(terminal.generation)
    )
      return { status: 'unavailable', reason: 'incompatible' }
    return { status: 'ready', terminal }
  } catch (error) {
    return error instanceof Error && error.message
      ? { status: 'unavailable', reason: 'unavailable', message: error.message }
      : { status: 'unavailable', reason: 'unavailable' }
  }
}

export type OpenedTerminalOutcome =
  | Readonly<{ status: 'attached'; terminal: TerminalRecord }>
  | Readonly<{ status: 'unavailable'; reason: DevErrorCode; message?: string }>
  /** The context changed while the create was in flight; the new terminal was ended. */
  | Readonly<{ status: 'discarded' }>
  /** The context changed and the new terminal could not be ended; it is still running. */
  | Readonly<{ status: 'orphaned'; terminal: TerminalRecord }>

/**
 * Create a runtime terminal and bind it only if the world it was requested in
 * still holds. The create is an await, so the selected session, the layout
 * and its pane capacity can all change before it resolves; `canAttach` is
 * rechecked after the await, and a terminal that can no longer be shown is
 * ended through `discard` instead of being left running without a pane.
 */
export async function openCreatedTerminal(options: {
  create: () => ReturnType<typeof createSessionTerminal>
  /** Re-evaluated after the create resolves: same session, room for the pane. */
  canAttach: () => boolean
  attach: (terminal: TerminalRecord) => void
  discard: (terminal: TerminalRecord) => Promise<boolean>
}): Promise<OpenedTerminalOutcome> {
  const created = await options.create()
  if (created.status !== 'ready') return created
  if (options.canAttach()) {
    options.attach(created.terminal)
    return { status: 'attached', terminal: created.terminal }
  }
  let ended = false
  try {
    ended = await options.discard(created.terminal)
  } catch {
    ended = false
  }
  return ended ? { status: 'discarded' } : { status: 'orphaned', terminal: created.terminal }
}

const OUTCOME_MESSAGES: Readonly<Record<OpenedTerminalOutcome['status'], string>> = {
  attached: 'New terminal opened',
  discarded: 'The new terminal was closed because the view changed.',
  orphaned: 'Couldn’t close the new terminal. End it from the list.',
  unavailable: 'The runtime could not open a new terminal.',
}

export type OpenTerminalOptions = {
  execute: (command: DevCommand) => Promise<DevReply>
  /** The runtime the shell list is cached for; every terminal pane shares that list. */
  runtime?: object
  scope: Scope
  runtimeSessionId: string
  worktreeId: string
  shellProfileId: string | 'device-default'
  canAttach: () => boolean
  attach: (terminal: TerminalRecord) => void
}

/** What a New terminal ended with: `ok` false is a failure the person must see, not only hear. */
export type OpenTerminalResult = Readonly<{ ok: boolean; message: string }>

/** The sentence for an outcome; a refusal carries the runtime's own reason when it gave one. */
export function openTerminalResult(outcome: OpenedTerminalOutcome): OpenTerminalResult {
  if (outcome.status === 'unavailable')
    return {
      ok: false,
      message: outcome.message
        ? `The runtime could not open a new terminal: ${outcome.message}`
        : OUTCOME_MESSAGES.unavailable,
    }
  return { ok: outcome.status !== 'orphaned', message: OUTCOME_MESSAGES[outcome.status] }
}

/**
 * Start a terminal for one session worktree and hand it to `attach` only while
 * `canAttach` still holds. `shellProfileId` picks a shell; `'device-default'`
 * uses the device default while the host still advertises it. Resolves the
 * outcome's sentence and whether it opened.
 */
export async function openTerminal(options: OpenTerminalOptions): Promise<OpenTerminalResult> {
  const { execute, scope, runtimeSessionId, worktreeId } = options
  const shellProfileId =
    options.shellProfileId === 'device-default'
      ? resolveDefaultShellProfileId(
          await (options.runtime
            ? cachedShellProfiles({ runtime: options.runtime, execute, scope })
            : listShellProfiles({ execute, scope })),
          toolbarPreferences().defaultShellProfileId
        )
      : options.shellProfileId
  const outcome = await openCreatedTerminal({
    create: () =>
      createSessionTerminal({
        execute,
        scope,
        runtimeSessionId,
        worktreeId,
        ...(shellProfileId !== undefined ? { shellProfileId } : {}),
      }),
    canAttach: options.canAttach,
    attach: options.attach,
    discard: async (terminal) => {
      const target = { runtimeSessionId, worktreeId, terminalId: terminal.id }
      if (await terminateSessionTerminal({ execute, scope, ...target })) return true
      // A session closed during the create ends its terminals itself: gone is what was wanted.
      const left = await resolveSelectedTerminal({ execute, scope, selection: target })
      return left.status !== 'ready' && (left.ended === true || left.reason === 'not_found')
    },
  })
  return openTerminalResult(outcome)
}
