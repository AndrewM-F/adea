// A new Dev session opens a terminal that is already running the person's default CLI harness:
// the harness and model they last chose (the same memory first run and the session launch panel
// keep), else this machine's preferred one. The runtime spawns the harness into a fresh terminal
// of the session and binds the run to it, so Dev view only has to show that terminal.
import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { DevHarnessTerminalLaunch, DevSessionChatTarget } from '@adea-ai/dev-view'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { DevReply } from '@adea-ai/types/dev-runtime'
import { launchSelectionMemory } from '@adea-ai/workspace-ui/launch-selection-memory'

import { deviceLaunchChoice, readLaunchFacts, type LaunchSelection } from './dev-launch-decision'

// Workspace navigation names the result type from here: a type import of the Dev View barrel there
// would break its lazy-boundary check.
export type { DevHarnessTerminalLaunch }

type Input = Readonly<{
  client: Pick<AgentHqApiClient, 'getWorkspace'>
  runtime: DevRuntimeService
  workspaceId: string
  target: DevSessionChatTarget
  /** The remembered pick; defaults to the shared launch-selection memory. */
  selection?: LaunchSelection
}>

function refusal(reply: DevReply, fallback: string): string {
  return !reply.ok && reply.error.message ? reply.error.message : fallback
}

export async function launchDefaultHarnessTerminal(
  input: Input
): Promise<DevHarnessTerminalLaunch> {
  const { runtime, target } = input
  const facts = await readLaunchFacts({
    client: input.client,
    runtime,
    scope: target.scope,
    workspaceId: input.workspaceId,
    readDefaultModel: async () => ({ kind: 'harness_default' }),
  })
  const choice = deviceLaunchChoice(
    facts.installations,
    input.selection ?? launchSelectionMemory().last
  )
  if (!choice) return { ok: false, message: 'no harness is installed on this machine' }

  // The launch is fenced on the session's generation, read fresh: it was just created.
  const listed = await runtime.execute(
    buildDevCommand({
      operation: 'dev.session.list',
      scope: target.scope,
      body: { runtimeSessionId: target.runtimeSessionId, limit: 1 },
    })
  )
  if (!listed.ok) return { ok: false, message: refusal(listed, 'the session could not be read') }
  const session = (listed.value as { items?: readonly { id?: unknown; generation?: unknown }[] })
    .items?.[0]
  if (session?.id !== target.runtimeSessionId || typeof session.generation !== 'number')
    return { ok: false, message: 'the session is not listed yet' }

  const launched = await runtime.execute(
    buildDevCommand({
      operation: 'dev.session.launchHarness',
      scope: target.scope,
      body: {
        runtimeSessionId: target.runtimeSessionId,
        expectedGeneration: session.generation,
        harnessInstallationId: choice.installation.id,
        agentProfileId: facts.agent.profileId,
        agentProfileVersion: facts.agent.profileVersion,
        ...(choice.modelId ? { modelId: choice.modelId } : {}),
        // Always the terminal: this is the CLI, even for a harness that also speaks ACP.
        attachTerminal: true,
      },
      resource: {
        kind: 'runtime_session',
        id: target.runtimeSessionId,
        generation: session.generation,
      },
      idempotencyKey: crypto.randomUUID(),
    })
  )
  if (!launched.ok)
    return { ok: false, message: refusal(launched, `${choice.installation.name} did not start`) }
  const terminalId = (launched.value as { terminalId?: unknown }).terminalId
  return typeof terminalId === 'string' && terminalId !== ''
    ? { ok: true, terminalId }
    : { ok: false, message: `${choice.installation.name} started without a terminal` }
}
