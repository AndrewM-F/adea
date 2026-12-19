// adea#451: `dev.session.steer` under the existing M10 session capability, and the two adapters it
// starts with. They differ on purpose:
// - Codex in its TUI (`codex-app-server`, `immediate`): the TUI's thread is followed through
//   Codex's own app-server (native-session.ts); a steer is that server's `turn/steer`, bound to the
//   turn id the follower saw running. The TUI is never typed into.
// - A structured lane (Claude Code stream-json, or an ACP harness with prompt delivery;
//   `next_turn`): the host holds the text and hands it to the same run over the same lane at the
//   end of the running turn, with the follow-up queue's fences, and records the hand-off as one
//   `turn.user_input` like any other delivered prompt. The queue itself is never drained.
// Any other run (a TUI with no structured server) reports `unsupported`.
import type {
  HarnessRun,
  RuntimeSession,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import type { AcpLane } from './acp-lane'
import type { CodexAppServerFollower } from './native-session'
import type { RunHistoryStore } from './runs'
import {
  createSteerCoordinator,
  steerStorageFile,
  type SteerAdapter,
  type SteerAdapterLookup,
  type SteerCoordinator,
} from './steer'

/**
 * The turn a structured run is working on: named by when the run last went to `working` from an
 * input boundary (or from starting), so a permission prompt inside a turn does not start another.
 */
export function structuredTurnId(
  run: HarnessRun,
  transitions: readonly Readonly<{ from: string; to: string; observedAt: string }>[]
): string | undefined {
  if (run.state !== 'working') return undefined
  for (let index = transitions.length - 1; index >= 0; index -= 1) {
    const step = transitions[index]!
    if (step.to === 'working' && step.from !== 'awaiting_approval' && step.from !== 'unknown')
      return `${run.id}@${step.observedAt}`
  }
  return `${run.id}@${run.startedAt ?? 'start'}`
}

/** The `immediate` adapter over a followed Codex thread. */
export function codexSteerAdapter(follower: CodexAppServerFollower): SteerAdapter {
  return {
    id: 'codex-app-server',
    mode: 'immediate',
    activeTurn: () => follower.activeTurnId(),
    steer: ({ turnId, text, signal }) => follower.steer({ expectedTurnId: turnId, text, signal }),
  }
}

export function registerSteer(input: {
  authority: Pick<ChannelAuthority, 'registerCommandProvider' | 'reauthorizeCommand'>
  scope: Scope
  dataDir?: string
  resolveSession: (id: string) => RuntimeSession | undefined
  runs: Pick<RunHistoryStore, 'get' | 'transitions'>
  lane: Pick<AcpLane, 'readyFor' | 'deliverPrompt'>
  /** The host's lane driver hands prompts over (`deliverPrompt`). */
  structuredDelivery: boolean
  /** The followed Codex thread of a run in its TUI, when there is one. */
  codexFollower: (harnessRunId: string) => CodexAppServerFollower | undefined
  /** The harness family of an installation (`claude-code`, `codex`, ...), for the adapter's name. */
  family: (installationId: string) => string | undefined
  /** Records a next-turn hand-off as the run's `turn.user_input`. */
  recordDelivered: (input: {
    session: RuntimeSession
    run: HarnessRun
    commandId: string
    text: string
    bytes: number
    acpConnectionId: string
    acpConnectionGeneration: number
  }) => void
  deliveryTimeoutMs?: number
}): SteerCoordinator {
  const adapterFor = (run: HarnessRun): SteerAdapterLookup => {
    if (run.terminalId !== undefined) {
      const follower = input.codexFollower(run.id)
      return follower ? codexSteerAdapter(follower) : { unsupported: 'adapter_unsupported' }
    }
    if (!input.structuredDelivery) return { unsupported: 'adapter_unsupported' }
    const connection = input.lane.readyFor(run.runtimeSessionId)
    if (!connection || connection.harnessInstallationId !== run.installationId)
      return { unsupported: 'not_connected' }
    return {
      id: input.family(run.installationId) === 'claude-code' ? 'claude-stream-json' : 'acp-lane',
      mode: 'next_turn',
      activeTurn: (current) => structuredTurnId(current, input.runs.transitions(current.id)),
      async deliverNextTurn({ run: current, commandId, text, signal }) {
        const lane = input.lane.readyFor(current.runtimeSessionId)
        const session = input.resolveSession(current.runtimeSessionId)
        if (!lane || !session || lane.harnessInstallationId !== current.installationId)
          return { ok: false, failure: 'refused' }
        const bytes = new TextEncoder().encode(text).byteLength
        const result = await input.lane.deliverPrompt({
          acpConnectionId: lane.id,
          expectedGeneration: lane.generation,
          runtimeSessionId: current.runtimeSessionId,
          harnessRunId: current.id,
          prompt: text,
          signal,
        })
        if (!result.ok)
          return {
            ok: false,
            failure: result.code === 'delivery_ambiguous' ? 'ambiguous' : 'refused',
          }
        if (result.bytes !== bytes) return { ok: false, failure: 'ambiguous' }
        input.recordDelivered({
          session,
          run: current,
          commandId,
          text,
          bytes,
          acpConnectionId: lane.id,
          acpConnectionGeneration: lane.generation,
        })
        return { ok: true }
      },
    }
  }
  const coordinator = createSteerCoordinator({
    resolveSession: (id) => {
      const session = input.resolveSession(id)
      if (
        !session ||
        session.scope.accountId !== input.scope.accountId ||
        session.scope.workspaceId !== input.scope.workspaceId ||
        session.scope.runtimeNodeId !== input.scope.runtimeNodeId
      )
        return undefined
      return {
        generation: session.generation,
        archived: session.archived,
        ...(session.activeHarnessRunId !== undefined
          ? { activeHarnessRunId: session.activeHarnessRunId }
          : {}),
      }
    },
    run: (id) => input.runs.get(id),
    adapterFor,
    ...(input.dataDir
      ? {
          storageFile: steerStorageFile(
            input.dataDir,
            JSON.stringify([
              input.scope.accountId,
              input.scope.workspaceId,
              input.scope.runtimeNodeId,
            ])
          ),
        }
      : {}),
    ...(input.deliveryTimeoutMs !== undefined
      ? { deliveryTimeoutMs: input.deliveryTimeoutMs }
      : {}),
  })
  input.authority.registerCommandProvider('dev.session.steer', (command, identity) => {
    if (
      command.scope.accountId !== input.scope.accountId ||
      command.scope.workspaceId !== input.scope.workspaceId ||
      command.scope.runtimeNodeId !== input.scope.runtimeNodeId
    )
      throw {
        code: 'channel_unauthorized',
        retryable: false,
        message: 'steer scope is not authorized',
      }
    return coordinator.execute(command.body, {
      authorize: () => input.authority.reauthorizeCommand(command, identity),
    })
  })
  return coordinator
}
