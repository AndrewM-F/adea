// adea#439: an Octy turn's change of state reaches background-update delivery once, with a stable
// id, the turn's agent and a link to its conversation, and nothing from the conversation itself.
// The same state read again (a reconnect, a poll) is not a change. The Pi host is a fake session on
// a paired machine, as in local-agent-unservable-turn.test.ts.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RelayLeadError } from '@adea-ai/api-client/relay-lead'

import type { ActivityEvent } from '@adea-ai/dev-view/chat/notifications'

import { createLocalAgent, localActivityScopeKey } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const WORKSPACE = 'wrk_personal'
const base = `/v1/workspaces/${WORKSPACE}`

/** One signed host answer, as the relay hands it on. */
const answerOf = (operation: string, status: number, body: unknown) => ({
  operation,
  plaintext: Buffer.from(JSON.stringify({ status, body })).toString('base64url'),
  result: { targetDeviceId: 'this-mac' },
})

/** The host's refusal of a lead call: its code, its status, and the signed answer carrying both. */
const refusal = (operation: string, code: string, status = 503, details?: object) =>
  new RelayLeadError(
    code,
    status,
    answerOf(operation, status, {
      error: { code, message: 'Lead dispatch request could not be completed', details },
    }) as never
  )

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-activity-'))
  dirs.push(dir)
  const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
  const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
  const store = openLocalAgentStore(join(dir, 'activity.sqlite'))
  // What the host does with a turn's reads and commands; each test says.
  const host = {
    status: async (_dispatchId: string): Promise<never> => {
      throw new Error('not set')
    },
    answerQuestion: async (_request: unknown): Promise<never> => {
      throw new Error('not set')
    },
  }
  const delivered: string[] = []
  const lead = {
    device: async () => ({ features: { leadIntentConversationSession: true } }),
    collectPrepare: async () => null,
    deliverIntent: async (intent: { intentId: string }) => {
      delivered.push(intent.intentId)
    },
    // Whether a follow-up prepares is all these tests read: it is handed over, then not answered.
    prepare: async () => {
      throw Object.assign(new Error('not in this test'), { code: 'RELAY_UNAVAILABLE' })
    },
    status: (dispatchId: string) => host.status(dispatchId),
    answerQuestion: (request: unknown) => host.answerQuestion(request),
  }
  const events: ActivityEvent[] = []
  const local = createLocalAgent({
    store,
    activity: (event) => events.push(event),
    scope: () => ({ identity, pairing }),
    host: () => undefined,
    direct: {
      chosen: () => ({ kind: 'direct', id: 'this-mac' }),
      open: async () =>
        ({
          workspaceId: pairing.controlPlaneWorkspaceId,
          principalId: pairing.relay.principalId,
          deviceId: 'this-mac',
          lead,
        }) as never,
    },
  })
  const call = async (method: string, path: string, body?: unknown) => {
    const result = await local.request({
      method,
      path: `${base}${path}`,
      ...(body === undefined ? {} : { body }),
    })
    if (!result.handled) throw new Error(`unhandled ${method} ${path}`)
    return result as { handled: true; status: number; body: any }
  }
  return { local, store, call, host, delivered, events, pairing }
}

describe('Octy turn updates', () => {
  test('a failed turn is announced once, with its agent and conversation and no content', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const channel = (
      await context.call('POST', '/channels', { kind: 'direct_agent', agentId: octy.id })
    ).body.channel
    await context.call('POST', `/channels/${channel.id}/messages`, {
      messageId: 'msg-1',
      bodySealed: await context.local.content.seal('msg-1', 'prompt', 'say token_sk-secret'),
      leadTurn: true,
    })
    const turn = context.store.leadTurnForMessage('msg-1')!
    context.store.saveLeadTurnStatus(turn.intentId, {
      ...turn.status,
      state: 'awaiting_input',
      dispatchId: 'dsp-1',
    })
    context.events.length = 0
    context.host.status = async () => {
      throw refusal('pi-durable.lead.status', 'PI_PRODUCTION_PRODUCT_CHANGED')
    }
    const read = () =>
      context.local
        .invoke('turns', 'status', [turn.intentId, context.store.leadTurn(turn.intentId)!.status])
        .catch((error: unknown) => error)
    await read()
    await read()
    expect(context.events).toEqual([
      {
        id: `lead:${turn.intentId}:dsp-1:failed`,
        kind: 'failed',
        source: 'agent',
        scopeKey: localActivityScopeKey(context.pairing.controlPlaneWorkspaceId),
        agentId: octy.id,
        startedByPerson: true,
        link: {
          workspaceId: context.pairing.controlPlaneWorkspaceId,
          channelId: channel.id,
          messageId: 'msg-1',
        },
      },
    ])
    expect(JSON.stringify(context.events)).not.toContain('secret')
  })
})
