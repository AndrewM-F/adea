// Moving a session's harness conversation between its CLI (a terminal) and chat: a new run reopens
// the conversation an ended run held (`resumeFromHarnessRunId`), and starts a fresh one when the
// host says that conversation cannot be reopened.
import type { DevErrorCode, HarnessRun, Scope, TerminalRecord } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../../platform'
import { buildDevCommand } from '../../browser/command'

import { ChatRuntimeError, executeChatCommand } from './commands'
import type { ChatConversation, ConversationLaunchInput } from './types'

/** Refusals that mean the earlier conversation cannot be reopened, so a fresh one starts instead. */
const FRESH_CONVERSATION_CODES: ReadonlySet<DevErrorCode> = new Set([
  'capability_unavailable',
  'not_found',
])

const ENDED_RUN_STATES: ReadonlySet<HarnessRun['state']> = new Set([
  'completed',
  'failed',
  'cancelled',
  'disconnected',
])

export type ConversationHandoffWait = Readonly<{
  /** How long the terminal run gets to end before the handoff gives up. Default 5 s. */
  timeoutMs?: number
  /** How often the host is asked whether it has. Default 150 ms. */
  intervalMs?: number
}>

type Launch = (
  runtimeSessionId: string,
  input: ConversationLaunchInput
) => Promise<ChatConversation>

/**
 * Launches `input` reopening `fromHarnessRunId`'s conversation. When the host cannot reopen it
 * (the harness cannot resume, or the run recorded no conversation), launches once more without
 * it, which starts a fresh conversation. Any other refusal stands.
 */
export async function launchContinuing(
  launch: Launch,
  runtimeSessionId: string,
  input: ConversationLaunchInput,
  fromHarnessRunId: string
): Promise<ChatConversation> {
  const { resumeFromHarnessRunId: _resume, idempotencyKey: _key, ...fresh } = input
  try {
    return await launch(runtimeSessionId, { ...input, resumeFromHarnessRunId: fromHarnessRunId })
  } catch (error) {
    if (!(error instanceof ChatRuntimeError) || !FRESH_CONVERSATION_CODES.has(error.code))
      throw error
    // A new key: the refused launch committed nothing, and its body differs from this one.
    return launch(runtimeSessionId, fresh)
  }
}

export type ConversationHandoffDeps = Readonly<{
  service: DevRuntimeService
  scope: Scope
  /** The session as the model holds it, attached first when it holds none. */
  conversation(runtimeSessionId: string): Promise<ChatConversation>
  cancel(runtimeSessionId: string, harnessRunId: string): Promise<unknown>
  refresh(runtimeSessionId: string): Promise<ChatConversation>
  launch: Launch
  wait?: ConversationHandoffWait
}>

const handoffError = (message: string, retryable = false) =>
  new ChatRuntimeError({ code: 'invalid_state', retryable, message })

/**
 * Moves a session's agent from its terminal into chat: stops the terminal run, ends its terminal,
 * waits for the host to see both gone, then starts the same harness on the structured lane
 * reopening that conversation (a fresh one when it cannot be reopened).
 */
export async function handoffTerminalRunToChat(
  deps: ConversationHandoffDeps,
  runtimeSessionId: string,
  harnessRunId?: string
): Promise<ChatConversation> {
  const current = await deps.conversation(runtimeSessionId)
  const runId = harnessRunId ?? current.activeHarnessRunId
  const readRun = async (): Promise<HarnessRun | undefined> => {
    const page = await executeChatCommand<{ items: readonly HarnessRun[] }>(
      deps.service,
      buildDevCommand({
        operation: 'dev.harness.runs',
        scope: deps.scope,
        body: { runtimeSessionId, limit: 20 },
      })
    )
    return page.items.find((item) => item.id === runId)
  }
  const readTerminal = async (terminalId: string): Promise<TerminalRecord | undefined> => {
    const page = await executeChatCommand<{ items: readonly TerminalRecord[] }>(
      deps.service,
      buildDevCommand({
        operation: 'dev.terminal.list',
        scope: deps.scope,
        body: { runtimeSessionId, limit: 500 },
      })
    )
    return page.items.find((item) => item.id === terminalId)
  }
  const run = runId === undefined ? undefined : await readRun()
  if (!run || run.terminalId === undefined)
    throw handoffError('This session has no agent running in a terminal.')
  const terminalId = run.terminalId
  // The host's own test (`terminalAlive`): the run's terminal, at its generation, not yet exited.
  const terminalAlive = (terminal: TerminalRecord | undefined): terminal is TerminalRecord =>
    terminal !== undefined &&
    terminal.state !== 'exited' &&
    (run.terminalGeneration === undefined || terminal.generation === run.terminalGeneration)

  if (!ENDED_RUN_STATES.has(run.state)) {
    try {
      await deps.cancel(runtimeSessionId, run.id)
    } catch (error) {
      // It ended on its own meanwhile; that is what the stop was for.
      if (!(error instanceof ChatRuntimeError) || error.code !== 'already_completed') throw error
    }
  }
  // Cancelling a terminal run signals nothing: the CLI keeps running until its terminal ends.
  const terminal = await readTerminal(terminalId)
  if (terminalAlive(terminal)) {
    try {
      await executeChatCommand(
        deps.service,
        buildDevCommand({
          operation: 'dev.terminal.terminate',
          scope: deps.scope,
          body: {
            terminalId: terminal.id,
            expectedGeneration: terminal.generation,
            confirmationId: `handoff-${terminal.id}-${terminal.generation}`,
          },
          resource: { kind: 'terminal', id: terminal.id, generation: terminal.generation },
        })
      )
    } catch (error) {
      if (!(error instanceof ChatRuntimeError) || error.code !== 'not_found') throw error
    }
  }

  const timeoutMs = deps.wait?.timeoutMs ?? 5_000
  const intervalMs = deps.wait?.intervalMs ?? 150
  const attempts = Math.max(1, Math.ceil(timeoutMs / Math.max(1, intervalMs)))
  let ended = false
  for (let attempt = 0; attempt < attempts && !ended; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, intervalMs))
    const [latestRun, latestTerminal] = await Promise.all([readRun(), readTerminal(terminalId)])
    ended =
      (latestRun === undefined || ENDED_RUN_STATES.has(latestRun.state)) &&
      !terminalAlive(latestTerminal)
  }
  if (!ended)
    throw handoffError(
      'The terminal is still running, so the conversation stayed there. Close it and try again.',
      true
    )

  // Stopping the run moved the session to a new generation; launch against the one it has now.
  await deps.refresh(runtimeSessionId)
  return launchContinuing(
    deps.launch,
    runtimeSessionId,
    {
      harnessInstallationId: run.installationId,
      agentProfileId: run.agentProfile.id,
      agentProfileVersion: run.agentProfile.version,
      ...(run.modelId !== undefined ? { modelId: run.modelId } : { harnessDefaultModel: true }),
      ...(run.effort !== undefined ? { effort: run.effort } : {}),
    },
    run.id
  )
}
