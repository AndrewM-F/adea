// Switch agent/model and Fork from turn (adea#399), on this machine only.
//
// The plan is pure and decides how the target gets the conversation:
//   - native resume: the same harness installation reopens the conversation it holds (the host's
//     `resumeFromHarnessRunId`), in the same session, with the new model or level;
//   - portable handoff: any other target (another harness, a fork at an earlier turn) starts a NEW
//     session whose first prompt is the reviewed, bounded handoff (`composePortableHandoff`).
// A fork never mutates the original session or its history. The original session and its worktree
// are kept; a new worktree is made only when the person chose one. An agent that is still working
// is stopped only on explicit confirmation, so two agents never write one checkout at once. The
// transition is journaled before dispatch and retried under the same idempotency keys, so a retry
// finds what the first attempt made instead of dispatching twice. Nothing moves to another machine.
import type { HarnessRun } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_terminal_terminate } from '@adea-ai/types/dev-runtime-operation-metadata'
import type { DevRuntimeService } from '../../platform'
import { run as runOperation } from '../../sidebar/runtime-actions'

import { ChatRuntimeError } from './commands'
import { branchSuffix, createWorktreeAt, readWorktreeBase } from './agent-worktrees'
import type { ChatConversationModel } from './index'
import { composePortableHandoff, handoffBudget, type PortableHandoff } from './portable-handoff'
import type { LineageAgent, LineageTransition, SessionLineageStore } from './session-lineage'
import type { ChatTurn } from './turns'
import type { ChatConversation, ConversationCreateInput } from './types'

/** One harness installed on this machine, as the switch and compare pickers offer it. */
export type AgentHarnessChoice = Readonly<{
  installationId: string
  family: string
  name: string
  /** Speaks ACP: runs as its own process and streams into chat. Otherwise it runs in a terminal. */
  acp: boolean
  models: readonly Readonly<{ id: string; displayName: string; contextTokens?: number }>[]
  efforts?: readonly string[]
}>

export type AgentChoices = Readonly<{
  /** The agent profile new sessions run as. */
  agentProfile: Readonly<{ id: string; version: number }>
  harnesses: readonly AgentHarnessChoice[]
}>

export type AgentTarget = Readonly<{
  installationId: string
  /** Absent: the harness's own default model. */
  modelId?: string
  effort?: string
}>

const ENDED_RUN_STATES: ReadonlySet<HarnessRun['state']> = new Set([
  'completed',
  'failed',
  'cancelled',
  'disconnected',
])

export const runIsLive = (run: HarnessRun | undefined): boolean =>
  run !== undefined && !ENDED_RUN_STATES.has(run.state)

/**
 * A live run that is mid-turn: stopping it loses work in flight, so the person confirms it. One
 * that finished its turn and waits at its prompt (`awaiting_input`) is stopped without asking.
 */
export const runIsWorking = (run: HarnessRun | undefined): boolean =>
  runIsLive(run) && run!.state !== 'awaiting_input'

/** The session's own newest run: not one launched alongside it in another pane. */
export function sessionRun(runs: readonly HarnessRun[]): HarnessRun | undefined {
  return runs
    .filter((run) => run.alongside !== true)
    .toSorted((left, right) => (right.startedAt ?? '').localeCompare(left.startedAt ?? ''))[0]
}

export type AgentSwitchRequest = Readonly<{
  mode: 'switch' | 'fork'
  source: ChatConversation
  /** The session's newest own run, read from the host just before planning. */
  sourceRun?: HarnessRun
  target: AgentTarget
  /** `same` keeps working in the source's checkout; `new` makes a worktree at its exact commit. */
  worktree: 'same' | 'new'
  /** Fork: the prompt event id of the last turn carried over. */
  forkTurnId?: string
  newPrompt: string
  turns: readonly ChatTurn[]
  historyComplete: boolean
}>

export type AgentSwitchRefusal =
  | 'archived'
  | 'unsupported_target'
  | 'unsupported_model'
  | 'no_change'
  | 'fork_turn_not_found'
  | 'nothing_to_hand_off'
  | 'prompt_too_long'

export type AgentSwitchPlan =
  | Readonly<{
      kind: 'native_resume'
      source: LineageAgent
      target: LineageAgent & Readonly<{ acp: boolean }>
      fromHarnessRunId: string
      /** The source agent is running and is stopped first. */
      needsStop: boolean
      /** It is mid-turn, so the person confirms the stop; an idle agent is stopped unasked. */
      stopNeedsConfirmation: boolean
    }>
  | Readonly<{
      kind: 'portable_handoff'
      source?: LineageAgent
      target: LineageAgent & Readonly<{ acp: boolean }>
      handoff: Extract<PortableHandoff, { ok: true }>
      worktree: 'same' | 'new'
      needsStop: boolean
      stopNeedsConfirmation: boolean
      /** Why the conversation cannot be reopened natively, in words. */
      whyPortable: string
    }>
  | Readonly<{ kind: 'refused'; reason: AgentSwitchRefusal; message: string }>

const refuse = (reason: AgentSwitchRefusal, message: string): AgentSwitchPlan => ({
  kind: 'refused',
  reason,
  message,
})

function agentOf(
  choices: AgentChoices,
  installationId: string,
  modelId?: string,
  effort?: string
): (LineageAgent & { acp: boolean }) | undefined {
  const harness = choices.harnesses.find((entry) => entry.installationId === installationId)
  if (!harness) return undefined
  return {
    installationId,
    harness: harness.name,
    acp: harness.acp,
    ...(modelId ? { modelId } : {}),
    ...(effort ? { effort } : {}),
  }
}

export function planAgentSwitch(
  request: AgentSwitchRequest,
  choices: AgentChoices
): AgentSwitchPlan {
  if (request.source.archived)
    return refuse('archived', 'This conversation is archived. Restore it first.')
  const harness = choices.harnesses.find(
    (entry) => entry.installationId === request.target.installationId
  )
  if (!harness)
    return refuse(
      'unsupported_target',
      'That agent is not installed on this machine. Switching to another machine is not supported.'
    )
  if (
    request.target.modelId !== undefined &&
    harness.models.length > 0 &&
    !harness.models.some((model) => model.id === request.target.modelId)
  )
    return refuse('unsupported_model', `${harness.name} does not offer that model here.`)
  const run = request.sourceRun
  const source = run ? agentOf(choices, run.installationId, run.modelId, run.effort) : undefined
  const target = agentOf(
    choices,
    request.target.installationId,
    request.target.modelId,
    request.target.effort
  )!
  const live = runIsLive(run)

  if (
    request.mode === 'switch' &&
    run &&
    run.installationId === request.target.installationId &&
    (run.modelId ?? '') === (request.target.modelId ?? '') &&
    (run.effort ?? '') === (request.target.effort ?? '')
  )
    return refuse('no_change', 'This conversation already runs that agent and model.')

  if (
    request.mode === 'switch' &&
    request.worktree === 'same' &&
    run &&
    run.installationId === request.target.installationId &&
    run.nativeConversationId !== undefined
  )
    return {
      kind: 'native_resume',
      source: source ?? { installationId: run.installationId, harness: harness.name },
      target,
      fromHarnessRunId: run.id,
      needsStop: live,
      stopNeedsConfirmation: runIsWorking(run),
    }

  const model = harness.models.find((entry) => entry.id === request.target.modelId)
  const handoff = composePortableHandoff({
    mode: request.mode,
    source: {
      harness: source?.harness ?? 'Unknown agent',
      ...(source?.modelId ? { modelId: source.modelId } : {}),
      title: request.source.title,
    },
    target: { harness: harness.name, ...(target.modelId ? { modelId: target.modelId } : {}) },
    turns: request.turns,
    ...(request.mode === 'fork' && request.forkTurnId !== undefined
      ? { throughTurnId: request.forkTurnId }
      : {}),
    newPrompt: request.newPrompt,
    historyComplete: request.historyComplete,
    budgetChars: handoffBudget(model?.contextTokens),
  })
  if (!handoff.ok) return refuse(handoff.reason, handoff.message)
  const whyPortable =
    request.mode === 'fork'
      ? 'A fork starts a new session. This machine cannot copy a harness’s native conversation, so the fork carries a reviewed summary.'
      : run === undefined
        ? 'The original agent’s run is not known, so its conversation cannot be reopened.'
        : run.installationId !== request.target.installationId
          ? 'Another agent cannot reopen this harness’s own conversation, so it gets a reviewed summary.'
          : request.worktree === 'new'
            ? 'A new worktree needs a new session, so the agent gets a reviewed summary.'
            : 'This harness did not record a conversation it can reopen, so it gets a reviewed summary.'
  return {
    kind: 'portable_handoff',
    ...(source ? { source } : {}),
    target,
    handoff,
    worktree: request.worktree,
    // Two agents never write one checkout at once.
    needsStop: live && request.worktree === 'same',
    stopNeedsConfirmation: runIsWorking(run) && request.worktree === 'same',
    whyPortable,
  }
}

export type AgentSwitchDeps = Readonly<{
  model: Pick<ChatConversationModel, 'create' | 'relaunch' | 'cancel' | 'runs' | 'attach'>
  runtime: DevRuntimeService
  journal: SessionLineageStore
  choices: AgentChoices
  now?: () => Date
  /**
   * The source's agent was stopped for the switch: the session as the host now has it, in its new
   * generation, so the source chat follows it instead of reading as replaced (adea#399).
   */
  onSourceStopped?: (conversation: ChatConversation) => void
  /** How long a stopped agent gets to end before the switch gives up. Default 5 s. */
  stopTimeoutMs?: number
  stopIntervalMs?: number
}>

export type AgentSwitchOptions = Readonly<{
  /** One key per reviewed transition. A retry passes the same key. */
  key: string
  /** The person confirmed stopping the agent that is working (an idle one needs no confirmation). */
  confirmStop: boolean
}>

export type AgentSwitchResult = Readonly<{
  conversation: ChatConversation
  transition: LineageTransition
}>

const stateError = (
  message: string,
  code: 'invalid_state' | 'stale_generation' = 'invalid_state'
) => new ChatRuntimeError({ code, retryable: code === 'stale_generation', message })

/**
 * Ends a run's agent. One the host runs in a terminal is that terminal's program: ending the
 * terminal ends the agent, and the host settles its run from the observed exit in the session's own
 * generation, so the chat keeps its history. Cancelling such a run only marked it; the CLI kept
 * running and the session moved to a new, empty generation (adea#399). Any other run, or one whose
 * terminal could not be ended, is cancelled. Resolves whether it was cancelled.
 */
export async function endAgentRun(
  deps: Readonly<{ model: Pick<ChatConversationModel, 'cancel'>; runtime: DevRuntimeService }>,
  scope: ChatConversation['scope'],
  run: HarnessRun
): Promise<boolean> {
  const ended =
    run.terminalId !== undefined && run.terminalGeneration !== undefined
      ? await runOperation(deps.runtime, devOperationMetadataFor_dev_terminal_terminate, {
          scope,
          body: {
            terminalId: run.terminalId,
            expectedGeneration: run.terminalGeneration,
            confirmationId: `stop-${run.terminalId}-${run.terminalGeneration}`,
          },
          resource: { kind: 'terminal', id: run.terminalId, generation: run.terminalGeneration },
        })
      : undefined
  if (ended?.ok) return false
  await cancelRun(deps, run)
  return true
}

async function cancelRun(
  deps: Readonly<{ model: Pick<ChatConversationModel, 'cancel'> }>,
  run: HarnessRun
): Promise<void> {
  try {
    await deps.model.cancel(run.runtimeSessionId, run.id)
  } catch (error) {
    if (!(error instanceof ChatRuntimeError) || error.code !== 'already_completed') throw error
  }
}

async function stopAndWait(deps: AgentSwitchDeps, source: ChatConversation, run: HarnessRun) {
  const runtimeSessionId = source.runtimeSessionId
  let cancelled = await endAgentRun(deps, source.scope, run)
  const deadline = Date.now() + (deps.stopTimeoutMs ?? 5_000)
  const interval = deps.stopIntervalMs ?? 150
  for (;;) {
    const current = (await deps.model.runs(runtimeSessionId)).find((item) => item.id === run.id)
    if (!runIsLive(current)) return
    if (Date.now() >= deadline) {
      // The terminal ended but no exit was observed for the run: the host is told to end it.
      if (!cancelled) {
        cancelled = true
        await cancelRun(deps, run)
        continue
      }
      throw stateError('The agent did not stop in time. Nothing was switched; try again.')
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

/**
 * Carries out a reviewed plan. Before anything changes, the source is re-read: a new generation or
 * a newer run than the one reviewed means the review is stale and nothing is dispatched.
 */
export async function executeAgentSwitch(
  deps: AgentSwitchDeps,
  request: AgentSwitchRequest,
  plan: AgentSwitchPlan,
  options: AgentSwitchOptions
): Promise<AgentSwitchResult> {
  if (plan.kind === 'refused') throw stateError(plan.message)
  const now = () => (deps.now ?? (() => new Date()))().toISOString()
  const source = request.source
  const sessionId = source.runtimeSessionId

  const prior = deps.journal.transition(options.key)
  if (prior?.state === 'completed' && prior.targetSessionId)
    return { conversation: await deps.model.attach(prior.targetSessionId), transition: prior }

  const current = await deps.model.attach(sessionId)
  if (current.generation !== source.generation)
    throw stateError(
      'This conversation changed since the review. Review it again.',
      'stale_generation'
    )
  const latest = sessionRun(await deps.model.runs(sessionId))
  if ((latest?.id ?? '') !== (request.sourceRun?.id ?? ''))
    throw stateError(
      'A newer agent run started since the review. Review it again.',
      'stale_generation'
    )
  if (plan.needsStop && plan.stopNeedsConfirmation && !options.confirmStop)
    throw stateError('The agent is still working. Confirm stopping it first.')

  const forkTurnNumber =
    request.forkTurnId !== undefined
      ? request.turns.findIndex(
          (turn) => turn.id === request.forkTurnId || turn.user?.id === request.forkTurnId
        ) + 1
      : undefined
  let transition: LineageTransition = {
    ...prior,
    key: options.key,
    scope: source.scope,
    mode: request.mode,
    continuity: plan.kind,
    state: 'pending',
    sourceSessionId: sessionId,
    sourceGeneration: source.generation,
    sourceTitle: source.title.slice(0, 120),
    ...(plan.source ? { sourceAgent: plan.source } : {}),
    targetAgent: {
      installationId: plan.target.installationId,
      harness: plan.target.harness,
      ...(plan.target.modelId ? { modelId: plan.target.modelId } : {}),
      ...(plan.target.effort ? { effort: plan.target.effort } : {}),
    },
    ...(request.forkTurnId !== undefined ? { forkTurnId: request.forkTurnId } : {}),
    ...(forkTurnNumber ? { forkTurnNumber } : {}),
    createdAt: prior?.createdAt ?? now(),
    updatedAt: now(),
  }
  deps.journal.putTransition(transition)

  try {
    if (plan.needsStop && latest) {
      await stopAndWait(deps, source, latest)
      // Stopping moved the source session to a new generation. Re-read, the source chat follows it.
      const stopped = await deps.model.attach(sessionId).catch(() => undefined)
      if (stopped) deps.onSourceStopped?.(stopped)
    }
    const profile = deps.choices.agentProfile
    const launchCommon = {
      agentProfileId: profile.id,
      agentProfileVersion: profile.version,
      harnessInstallationId: plan.target.installationId,
      ...(plan.target.modelId ? { modelId: plan.target.modelId } : { harnessDefaultModel: true }),
      ...(plan.target.effort ? { effort: plan.target.effort } : {}),
      attachTerminal: !plan.target.acp,
    }
    let conversation: ChatConversation
    if (plan.kind === 'native_resume') {
      conversation = await deps.model.relaunch(
        sessionId,
        { ...launchCommon, idempotencyKey: `${options.key}:launch` },
        plan.fromHarnessRunId
      )
      transition = { ...transition, targetSessionId: sessionId }
    } else {
      let worktreeId = source.worktreeId
      if (plan.worktree === 'new') {
        worktreeId =
          transition.createdWorktreeId ??
          (await (async () => {
            const base = await readWorktreeBase(deps.runtime, source.scope, {
              projectId: source.projectId,
              worktreeId: source.worktreeId,
            })
            if (!base.headSha) throw stateError('The source worktree’s commit could not be read.')
            return createWorktreeAt(deps.runtime, source.scope, {
              projectId: source.projectId,
              repoId: source.repoId,
              baseSha: base.headSha,
              branchName: `adea/${request.mode}-${branchSuffix(options.key)}`,
              idempotencyKey: `${options.key}:worktree`,
            })
          })())
        transition = { ...transition, createdWorktreeId: worktreeId, updatedAt: now() }
        deps.journal.putTransition(transition)
      }
      const create: ConversationCreateInput = {
        projectId: source.projectId,
        repoId: source.repoId,
        worktreeId,
        ...(source.taskId !== undefined ? { taskId: source.taskId } : {}),
        ...launchCommon,
        initialPrompt: plan.handoff.prompt,
        idempotencyKey: `${options.key}:session`,
      }
      conversation = await deps.model.create(create)
      transition = {
        ...transition,
        targetSessionId: conversation.runtimeSessionId,
        includedTurns: plan.handoff.includedTurns,
        consideredTurns: plan.handoff.consideredTurns,
        omitted: plan.handoff.omitted,
        handoffBytes: plan.handoff.bytes,
      }
    }
    const { failure: _failure, ...rest } = transition
    transition = { ...rest, state: 'completed', updatedAt: now() }
    deps.journal.putTransition(transition)
    return { conversation, transition }
  } catch (error) {
    transition = {
      ...transition,
      state: 'failed',
      failure: error instanceof Error ? error.message : 'The switch failed.',
      updatedAt: now(),
    }
    deps.journal.putTransition(transition)
    throw error
  }
}
