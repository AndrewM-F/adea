// Starting an ended run's agent again: a new run, in a new terminal, that reopens the conversation
// the ended one held. The Agents panel's Resume and the terminal menu's "Start again" use it.
// (`dev.session.resumeHarness` only records a new generation: it starts no process.)
import type { AcpConnection, HarnessRun, RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_harness_acpClose,
  devOperationMetadataFor_dev_harness_acpConnections,
  devOperationMetadataFor_dev_session_launchHarness,
  devOperationMetadataFor_dev_session_list,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import {
  run as execute,
  sessionResource,
  type DevNavActionResult,
  type Execute,
} from '../sidebar/runtime-actions'

/** Refusals that mean the conversation cannot be reopened, so a fresh one can start instead. */
const FRESH_CODES: ReadonlySet<string> = new Set(['capability_unavailable', 'not_found'])

export async function reopenRun(
  runtime: Execute,
  scope: Scope,
  ended: HarnessRun,
  options: Readonly<{
    /** Start a new conversation when the host cannot reopen the earlier one. */
    freshFallback?: boolean
    /** Start it beside the session's own agent when that one runs. */
    alongside?: boolean
  }> = {}
): Promise<DevNavActionResult<{ terminalId: string }>> {
  const runtimeSessionId = ended.runtimeSessionId
  const listed = await execute<{ items: readonly RuntimeSession[] }>(
    runtime,
    devOperationMetadataFor_dev_session_list,
    { scope, body: { runtimeSessionId, limit: 1 } }
  )
  if (!listed.ok) return listed
  const session = listed.value.items.find((item) => item.id === runtimeSessionId)
  if (!session) return { ok: false, message: 'This session is not listed.' }

  // A structured run that ended on its own can leave its connection open, and a terminal never
  // shares it. An ended terminal run holds none, so another agent's connection is left alone.
  if (ended.terminalId === undefined) {
    const open = await execute<{ items: readonly AcpConnection[] }>(
      runtime,
      devOperationMetadataFor_dev_harness_acpConnections,
      { scope, body: { runtimeSessionId, state: 'ready' } }
    )
    if (!open.ok) return open
    for (const connection of open.value.items) {
      if (connection.harnessInstallationId !== ended.installationId) continue
      const closed = await execute(runtime, devOperationMetadataFor_dev_harness_acpClose, {
        scope,
        body: { acpConnectionId: connection.id, expectedGeneration: connection.generation },
        resource: {
          kind: 'acp_connection',
          id: connection.id,
          generation: connection.generation,
        },
      })
      if (!closed.ok && closed.code !== 'not_found') return closed
    }
  }

  const launch = (resume: boolean) =>
    execute<HarnessRun>(runtime, devOperationMetadataFor_dev_session_launchHarness, {
      scope,
      body: {
        runtimeSessionId,
        expectedGeneration: session.generation,
        harnessInstallationId: ended.installationId,
        agentProfileId: ended.agentProfile.id,
        agentProfileVersion: ended.agentProfile.version,
        ...(ended.modelId !== undefined ? { modelId: ended.modelId } : {}),
        ...(ended.effort !== undefined ? { effort: ended.effort } : {}),
        // The conversation stays with the account it ran under; the host refuses any other.
        ...(ended.providerProfileId !== undefined
          ? { providerProfileId: ended.providerProfileId }
          : {}),
        attachTerminal: true,
        ...(options.alongside ? { alongside: true } : {}),
        ...(resume ? { resumeFromHarnessRunId: ended.id } : {}),
      },
      resource: sessionResource(session),
      idempotencyKey: crypto.randomUUID(),
    })
  const resumed = await launch(true)
  const launched =
    !resumed.ok && options.freshFallback && FRESH_CODES.has(resumed.code ?? '')
      ? await launch(false)
      : resumed
  if (!launched.ok) return launched
  const terminalId = launched.value.terminalId
  return terminalId
    ? { ok: true, value: { terminalId } }
    : { ok: false, message: 'The agent started without a terminal.' }
}
