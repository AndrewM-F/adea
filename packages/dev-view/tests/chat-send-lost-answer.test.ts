// A message to a Dev session joins the host's follow-up queue. When the host's answer is lost, or
// the hand-over after it fails, the composer keeps the text and the person sends it again. The
// host must then hold one message, not two. The host here keeps the rules of the real queue
// (apps/desktop/shell/src/dev-runtime/harness/follow-ups.ts): a key answers for its request, the
// version is part of that request, and the key is looked up before the version is checked.
import { beforeEach, describe, expect, test } from 'bun:test'

import type { DevCommand, DevReply, RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../src/platform'
import {
  createChatConversationModel,
  createFollowUpQueueController,
  createFollowUpQueuePort,
} from '../src/chat/model'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const SESSION: RuntimeSession = {
  id: '00000000-0000-4000-8000-000000000010',
  scope: SCOPE,
  projectId: 'project-1',
  repoId: 'repo-1',
  worktreeId: 'worktree-1',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: 1,
  version: 1,
}

type Item = { id: string; text: string; bytes: number; state: 'queued' }
type Action = 'read' | 'enqueue' | 'remove' | 'deliver'

const reply = (command: DevCommand, value: unknown) =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: 'request-1',
    ok: true,
    value,
    observedAt: '2026-09-22T10:00:00.000Z',
  }) as DevReply
const refusal = (command: DevCommand, code: string) =>
  ({
    ...reply(command, undefined),
    ok: false,
    error: { code, retryable: false, message: code },
  }) as unknown as DevReply

function queueHost() {
  let version = 1
  let items: Item[] = []
  let lastDelivery: { messageId: string; status: 'accepted' } | undefined
  const operations = new Map<string, string>()
  const agentTook: string[] = []
  const host = {
    delivery: 'busy' as 'busy' | 'ready',
    /** The next change of this kind lands, then its answer is lost. */
    loseAnswerTo: undefined as Action | undefined,
    /** The next change of this kind never reaches the host. */
    loseRequestTo: undefined as Action | undefined,
    refuseDelivery: false,
    agentTook,
    queued: () => items.map((item) => item.text),
    /** Another window's change. */
    changeElsewhere: () => void (version += 1),
    /** Another window puts a message in the queue. */
    queueElsewhere: (text: string) => {
      items.push({ id: `other-${text}`, text, bytes: text.length, state: 'queued' })
      version += 1
    },
    removeAll: () => {
      items = []
      version += 1
    },
  }
  const view = () => ({
    schemaVersion: 1,
    runtimeSessionId: SESSION.id,
    generation: SESSION.generation,
    version,
    delivery: host.delivery,
    items: items.map((item) => ({ ...item })),
    ...(lastDelivery ? { lastDelivery } : {}),
  })
  const change = (command: DevCommand): string | undefined => {
    const body = command.body as Record<string, unknown>
    const key = command.idempotencyKey ?? ''
    const digest = JSON.stringify(body)
    const prior = operations.get(key)
    if (prior !== undefined) return prior === digest ? undefined : 'idempotency_conflict'
    if (body['expectedVersion'] !== version) return 'stale_version'
    if (body['action'] === 'enqueue') {
      const text = String(body['text'])
      items.push({
        id: String(body['messageId']),
        text,
        bytes: new TextEncoder().encode(text).byteLength,
        state: 'queued',
      })
    } else if (body['action'] === 'remove') {
      items = items.filter((item) => item.id !== body['messageId'])
    } else {
      if (host.refuseDelivery) return 'capability_unavailable'
      const item = items.shift()
      if (!item) return 'not_found'
      agentTook.push(item.text)
      lastDelivery = { messageId: item.id, status: 'accepted' }
    }
    operations.set(key, digest)
    version += 1
    return undefined
  }
  const service: DevRuntimeService = {
    state: () => ({ status: 'ready' }),
    capabilitySnapshot: async () => ({
      scope: SCOPE,
      granted: [],
      unavailable: [],
      channelGeneration: 1,
      observedAt: '',
    }),
    execute: async (command) => {
      const observedAt = '2026-09-22T10:00:00Z'
      if (command.operation === 'dev.session.list')
        return reply(command, { items: [SESSION], observedAt })
      if (command.operation === 'dev.project.list')
        return reply(command, {
          items: [
            { id: 'project-1', scope: SCOPE, repoIds: ['repo-1'], lifecycle: 'ready', version: 1 },
          ],
          observedAt,
        })
      if (command.operation !== 'dev.session.followUps')
        return reply(command, { items: [], observedAt })
      const action = (command.body as { action: Action }).action
      if (action === 'read') return reply(command, view())
      if (host.loseRequestTo === action) {
        host.loseRequestTo = undefined
        throw new Error('The connection to this computer dropped.')
      }
      const refused = change(command)
      if (refused) return refusal(command, refused)
      if (host.loseAnswerTo === action) {
        host.loseAnswerTo = undefined
        throw new Error('The connection to this computer dropped.')
      }
      return reply(command, view())
    },
  }
  return { host, service }
}

describe('sending a message to a session again', () => {
  let host: ReturnType<typeof queueHost>['host']
  let send: (text: string) => Promise<void>
  beforeEach(async () => {
    const made = queueHost()
    host = made.host
    const model = createChatConversationModel(made.service, SCOPE)
    await model.attach(SESSION.id)
    send = (text) => model.send(SESSION.id, text)
  })

  test('after a lost answer, holds the message once', async () => {
    host.loseAnswerTo = 'enqueue'
    await expect(send('run the tests')).rejects.toThrow('dropped')
    await send('run the tests')
    expect(host.queued()).toEqual(['run the tests'])
  })

  test('after a refused hand-over, holds it once and hands over that one', async () => {
    host.delivery = 'ready'
    host.refuseDelivery = true
    await expect(send('run the tests')).rejects.toThrow()
    host.refuseDelivery = false
    await send('run the tests')
    expect(host.agentTook).toEqual(['run the tests'])
    expect(host.queued()).toEqual([])
  })

  test('after the hand-over answer was lost, does not give the agent it twice or give it another', async () => {
    host.delivery = 'ready'
    host.loseAnswerTo = 'deliver'
    await expect(send('run the tests')).rejects.toThrow('dropped')
    host.queueElsewhere('not yet')
    await send('run the tests')
    expect(host.agentTook).toEqual(['run the tests'])
    expect(host.queued()).toEqual(['not yet'])
  })

  test('that never arrived, queues it although the queue changed meanwhile', async () => {
    host.loseRequestTo = 'enqueue'
    await expect(send('run the tests')).rejects.toThrow('dropped')
    host.changeElsewhere()
    await send('run the tests')
    expect(host.queued()).toEqual(['run the tests'])
  })

  test('that was taken out of the queue meanwhile, queues it anew', async () => {
    host.loseAnswerTo = 'enqueue'
    await expect(send('run the tests')).rejects.toThrow('dropped')
    host.removeAll()
    await send('run the tests')
    expect(host.queued()).toEqual(['run the tests'])
  })

  test('once the first arrived, is a second message with the same words', async () => {
    await send('continue')
    await send('continue')
    expect(host.queued()).toEqual(['continue', 'continue'])
  })
})

function controllerFor(made: ReturnType<typeof queueHost>) {
  return createFollowUpQueueController({
    port: createFollowUpQueuePort(made.service, SCOPE),
    identity: { runtimeSessionId: SESSION.id, generation: SESSION.generation },
  })
}

describe('queueing a message again', () => {
  test('after a lost answer, reads the queue and counts the held message as queued', async () => {
    const made = queueHost()
    const controller = controllerFor(made)
    await controller.refresh()
    made.host.loseAnswerTo = 'enqueue'
    // Refused here, the composer would keep the text and the person would queue it twice.
    expect(await controller.enqueue('then lint')).toBe(true)
    expect(made.host.queued()).toEqual(['then lint'])
  })

  test('that never arrived, queues it although the queue changed meanwhile', async () => {
    const made = queueHost()
    const controller = controllerFor(made)
    await controller.refresh()
    made.host.loseRequestTo = 'enqueue'
    expect(await controller.enqueue('then lint')).toBe(false)
    made.host.changeElsewhere()
    await controller.refresh()
    expect(await controller.enqueue('then lint')).toBe(true)
    expect(made.host.queued()).toEqual(['then lint'])
  })
})
