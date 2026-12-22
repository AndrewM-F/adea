/*
 * An Octy approval as the shipped Pi host sends it (adea#448). `pi-host-approval-events.json` is the
 * output of the pinned release's own code, workspace-v10.19.0: its engine parked `run_on_machine` on
 * a `peer.terminal.write`, its adapter journaled the approval, and its page reader returned these
 * events. Regenerate it from the release when the pin moves; never write it by hand.
 *
 * The machine here seals those events like the device does, and everything after it is the app's own
 * client: the relay lead client opens, checks and decodes the page.
 */
import {
  generateContentKey,
  importContentKey,
  sealContent,
} from '@adea-ai/runtime-gateway-protocol/content-key'

import { AgentHqApiClient } from '../../src/index'
import { localAgentDrivers, type LocalAgentPort } from '../../src/local-agent'
import { createRelayContent } from '../../src/relay-content'
import type { RelayDeviceAnswer } from '../../src/relay-device-fetch'
import { createRelayLeadClient } from '../../src/relay-lead'
import recorded from './pi-host-approval-events.json'

export const HOST_DISPATCH = `dispatch_${'a'.repeat(32)}`
export const HOST_MESSAGE = 'message-1'
/** The approval as the host asked it, then as it was settled. */
export const hostApprovalEvents = recorded.events
export const hostApproval = recorded.events[0]!.payload as unknown as Readonly<{
  requestId: string
  effectDigest: string
  prompt: string
  standingRule: Readonly<Record<'tool' | 'action' | 'scope' | 'label' | 'short', string>>
}>

type Answer = Readonly<{ path: string; parameters: Record<string, unknown> }>

/**
 * A client whose workspace `workspaceId` runs its turns on a machine that answers with `events()`.
 * `signed-in` reads the machine over the relay; `local` reads it through the desktop bridge, which
 * keeps only an error's message.
 */
export async function approvalClient(input: {
  workspaceId: string
  mode: 'signed-in' | 'local'
  events: () => readonly unknown[]
}) {
  const workspaceId = `wsp_${'0'.repeat(26)}`
  const raw = await generateContentKey(3)
  const key = await importContentKey(raw.ckv, raw.raw)
  const content = createRelayContent({ session: { contentKeys: async () => [key] }, workspaceId })
  const seen: Answer[] = []
  const answers: Record<string, unknown>[] = []
  const lead = createRelayLeadClient({
    workspaceId,
    content,
    call: async (request: { path: string; body?: unknown }): Promise<RelayDeviceAnswer> => {
      const body = request.body as Record<string, unknown>
      const command = (body.payload ?? body.parameters) as Record<string, unknown>
      seen.push({ path: request.path, parameters: command })
      if (!request.path.endsWith('/events')) {
        answers.push(command)
        return {
          status: 409,
          body: { code: 'PI_APPROVAL_NOT_PENDING' },
          attestation: { result: {}, plaintext: 'p' },
        }
      }
      const afterSeq = Number(command.afterSeq)
      const page = input.events().slice(afterSeq)
      const sealed = await sealContent(
        key,
        { workspaceId, messageId: HOST_MESSAGE, field: `events:${afterSeq + 1}` },
        JSON.stringify(page)
      )
      return {
        status: 200,
        body: {
          requestId: body.requestId,
          correlation: body.correlation,
          data: {
            contractVersion: 1,
            dispatchId: HOST_DISPATCH,
            events: sealed,
            nextSeq: afterSeq + page.length,
            complete: false,
          },
        },
        attestation: { result: {}, plaintext: 'p' },
      }
    },
  })
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async () => Response.json({}, { status: 404 }),
  })
  const bridge: LocalAgentPort = {
    request: async () => ({ handled: false }),
    content: async () => undefined,
    call: async (_area, method, args) => {
      const driver = lead as unknown as Record<string, (...values: unknown[]) => Promise<unknown>>
      const answer = await driver[method]!(...args).then(
        (value) => ({ ok: true as const, value }),
        (error: Error) => ({ ok: false as const, message: error.message })
      )
      if (!answer.ok) throw new Error(answer.message)
      return JSON.parse(JSON.stringify(answer.value))
    },
  }
  if (input.mode === 'local') client.useLocalAgent(input.workspaceId, bridge)
  client.useMachineLeadEvents(
    input.workspaceId,
    input.mode === 'local' ? (localAgentDrivers(bridge).events as never) : lead
  )
  return { client, seen, answers }
}
