import { afterEach, describe, expect, jest, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  EXTERNAL_AGENT_LINK_POST_CONVERSATION_REF,
  EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
  EXTERNAL_AGENT_NUDGE_FRAME,
  newExternalAgentRecipientKeyPair,
  sealExternalAgentReply,
} from '@adea-ai/api-client/external-agents'

import type {
  ExternalAgentCloud,
  ExternalAgentStreamSocket,
} from '../shell/src/local-agent/external-agents'
import { createSignedInExternalAgents } from '../shell/src/local-agent/signed-in-external-agents'
import { openDeviceAgentStore } from '../shell/src/local-agent/store'

function memorySecrets() {
  const map = new Map<string, string>()
  return {
    get: (account: string) => map.get(account) ?? null,
    set: (account: string, value: string) => {
      map.set(account, value)
    },
    delete: (account: string) => {
      map.delete(account)
    },
  }
}

class FakeStreamSocket implements ExternalAgentStreamSocket {
  readonly #listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  closed = false

  addEventListener(type: string, listener: (...args: never[]) => void) {
    let set = this.#listeners.get(type)
    if (!set) {
      set = new Set()
      this.#listeners.set(type, set)
    }
    set.add(listener as (...args: unknown[]) => void)
  }
  removeEventListener(type: string, listener: (...args: never[]) => void) {
    this.#listeners.get(type)?.delete(listener as (...args: unknown[]) => void)
  }
  #emit(type: string, ...args: unknown[]) {
    for (const listener of this.#listeners.get(type) ?? []) listener(...args)
  }
  open() {
    this.#emit('open')
  }
  nudge() {
    this.#emit('message', { data: EXTERNAL_AGENT_NUDGE_FRAME })
  }
  drop(code = 1006) {
    this.closed = true
    this.#emit('close', { code })
  }
  close() {
    this.closed = true
  }
}

describe('desktop external agent push stream and link posts', () => {
  const dirs: string[] = []
  const cleanups: (() => void)[] = []

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn()
    jest.useRealTimers()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test('opens push socket, runs catch-up on connect, collects link posts on nudge, and notifies window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-ext-push-'))
    dirs.push(dir)
    const store = openDeviceAgentStore(join(dir, 'agent.sqlite'))
    const secrets = memorySecrets()
    const keys = await newExternalAgentRecipientKeyPair()
    const connectionId = '11111111-2222-3333-4444-555555555555'
    const agentId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const workspaceId = 'wrk-push'
    const stamp = new Date().toISOString()

    store.signedIn.insertExternalLink({
      agentId,
      connectionId,
      provider: 'grok_bot',
      state: 'ready',
      workspaceId,
      webhookUrl: 'https://grok.test/hook',
      webhookSet: true,
      createdAt: stamp,
      updatedAt: stamp,
    })
    secrets.set(`${connectionId}:reply-key`, keys.privateKey)

    const serverReplies: Array<{
      id: string
      deliveryKey: string
      purpose: 'message'
      conversationRef: string
      replyId: string
      sealed: { enc: string; ciphertext: string }
      late: boolean
      createdAt: string
    }> = []
    const acked: string[] = []
    let listCalls = 0
    const cloud: ExternalAgentCloud = async (method, path, body) => {
      if (method === 'GET' && path === `/api/v1/account/external-agents/${connectionId}/replies`) {
        listCalls += 1
        return { status: 200, body: { replies: [...serverReplies] } }
      }
      if (
        method === 'POST' &&
        path === `/api/v1/account/external-agents/${connectionId}/replies/ack`
      ) {
        const ids = (body as { replyIds: string[] }).replyIds
        acked.push(...ids)
        for (const id of ids) {
          const idx = serverReplies.findIndex((r) => r.id === id)
          if (idx >= 0) serverReplies.splice(idx, 1)
        }
        return { status: 200, body: { acknowledged: ids.length } }
      }
      return { status: 404, body: null }
    }

    const sockets: FakeStreamSocket[] = []
    const waitingNotifications: string[] = []
    const signedIn = createSignedInExternalAgents({
      tables: store.signedIn,
      cloud: () => cloud,
      secrets,
      openStream: (id) => {
        expect(id).toBe(connectionId)
        const sock = new FakeStreamSocket()
        sockets.push(sock)
        return sock
      },
      onRepliesWaiting: (ws) => waitingNotifications.push(ws),
    })

    // Seed one catch-up link post before the socket opens.
    serverReplies.push({
      id: 'rpl-catchup',
      deliveryKey: EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
      purpose: 'message',
      conversationRef: EXTERNAL_AGENT_LINK_POST_CONVERSATION_REF,
      replyId: 'post-user-1',
      sealed: await sealExternalAgentReply({
        recipientKey: keys.publicKey,
        connectionId,
        deliveryKey: EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
        reply: {
          schemaVersion: 'external-agent-reply/v1',
          text: 'Mirrored user message',
          replyId: 'post-user-1',
          receivedAt: stamp,
          role: 'user',
        },
      }),
      late: false,
      createdAt: stamp,
    })

    signedIn.start()
    cleanups.push(() => signedIn.stop())
    expect(sockets).toHaveLength(1)

    // Opening the socket triggers an immediate catch-up collect (no delivery waiting!).
    sockets[0]!.open()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(listCalls).toBe(1)
    expect(waitingNotifications).toEqual([workspaceId])
    expect(signedIn.held(workspaceId)).toEqual([
      {
        relayReplyId: 'rpl-catchup',
        agentId,
        replyId: 'post-user-1',
        text: 'Mirrored user message',
        role: 'user',
        post: true,
      },
    ])

    // Acknowledge the first post.
    await signedIn.acknowledge(workspaceId, 'rpl-catchup')
    expect(acked).toEqual(['rpl-catchup'])
    expect(signedIn.held(workspaceId)).toEqual([])

    // Now push a second link post (assistant) via WebSocket nudge.
    serverReplies.push({
      id: 'rpl-push-2',
      deliveryKey: EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
      purpose: 'message',
      conversationRef: EXTERNAL_AGENT_LINK_POST_CONVERSATION_REF,
      replyId: 'post-asst-2',
      sealed: await sealExternalAgentReply({
        recipientKey: keys.publicKey,
        connectionId,
        deliveryKey: EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
        reply: {
          schemaVersion: 'external-agent-reply/v1',
          text: 'Proactive assistant message',
          replyId: 'post-asst-2',
          receivedAt: stamp,
          role: 'assistant',
        },
      }),
      late: false,
      createdAt: stamp,
    })
    sockets[0]!.nudge()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(listCalls).toBe(2)
    expect(waitingNotifications).toEqual([workspaceId, workspaceId])
    expect(signedIn.held(workspaceId)).toEqual([
      {
        relayReplyId: 'rpl-push-2',
        agentId,
        replyId: 'post-asst-2',
        text: 'Proactive assistant message',
        role: 'assistant',
        post: true,
      },
    ])
  })

  test('reconnects with exponential backoff on drop and stops on 4403 revoked', async () => {
    jest.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), 'adea-ext-backoff-'))
    dirs.push(dir)
    const store = openDeviceAgentStore(join(dir, 'agent.sqlite'))
    const secrets = memorySecrets()
    const connectionId = '22222222-2222-3333-4444-555555555555'
    const stamp = new Date().toISOString()

    store.signedIn.insertExternalLink({
      agentId: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee',
      connectionId,
      provider: 'grok_bot',
      state: 'ready',
      workspaceId: 'wrk-backoff',
      webhookUrl: 'https://grok.test/hook',
      webhookSet: true,
      createdAt: stamp,
      updatedAt: stamp,
    })

    const sockets: FakeStreamSocket[] = []
    const signedIn = createSignedInExternalAgents({
      tables: store.signedIn,
      cloud: () => async () => ({ status: 200, body: { replies: [] } }),
      secrets,
      openStream: () => {
        const sock = new FakeStreamSocket()
        sockets.push(sock)
        return sock
      },
    })
    signedIn.start()
    cleanups.push(() => signedIn.stop())
    expect(sockets).toHaveLength(1)

    // Drop #1 -> reconnect after 1 s
    sockets[0]!.drop(1006)
    jest.advanceTimersByTime(999)
    expect(sockets).toHaveLength(1)
    jest.advanceTimersByTime(1)
    expect(sockets).toHaveLength(2)

    // Drop #2 -> reconnect after 2 s
    sockets[1]!.drop(1006)
    jest.advanceTimersByTime(1999)
    expect(sockets).toHaveLength(2)
    jest.advanceTimersByTime(1)
    expect(sockets).toHaveLength(3)

    // Drop with 4403 (revoked) -> does not reconnect
    sockets[2]!.drop(4403)
    jest.advanceTimersByTime(120_000)
    expect(sockets).toHaveLength(3)
  })
})

import {
  externalAgentPartGroup,
  orderExternalAgentParts,
} from '../shell/src/local-agent/external-agents'

test('multi-part replies sort by sequence within their answer and keep other messages in place', () => {
  const items = [
    { id: 'b2', deliveryKey: 'msg-b', sequence: 2 },
    { id: 'other', deliveryKey: 'msg-c' },
    { id: 'b1', deliveryKey: 'msg-b', sequence: 1 },
    {
      id: 'p2',
      deliveryKey: EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
      sequence: 2,
      sequenceId: 'ans',
    },
    {
      id: 'p1',
      deliveryKey: EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
      sequence: 1,
      sequenceId: 'ans',
    },
    { id: 'loose', deliveryKey: EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY, sequence: 1 },
  ]
  const ordered = orderExternalAgentParts(items, (item) =>
    externalAgentPartGroup(item.deliveryKey, item)
  )
  expect(ordered.map((item) => item.id)).toEqual(['b1', 'other', 'b2', 'p1', 'p2', 'loose'])
})
