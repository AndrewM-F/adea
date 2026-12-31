import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  generateContentKey,
  importContentKey,
  type ContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'

import { createApiClient } from '../../src'
import { createRelayContent } from '../../src/relay-content'
import {
  createOpenedSealAccess,
  messageStatusText,
  projectOpenedMemoryEntries,
  projectOpenedMemoryEntry,
  projectOpenedMessage,
  projectOpenedMessagePage,
  projectRuntimeNodes,
} from '../../src/client/response-projections'
import type { ApiMessagePage } from '../../src/client/types'

const WORKSPACE = 'wsp_test'
const restores: (() => void)[] = []
afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

function watchArray(method: 'map' | 'filter') {
  const spy = spyOn(Array.prototype, method)
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    spy.mockRestore()
  }
  restores.push(restore)
  return () => {
    const count = spy.mock.calls.length
    restore()
    return count
  }
}

function watchPromiseAll() {
  const spy = spyOn(Promise, 'all')
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    spy.mockRestore()
  }
  restores.push(restore)
  return () => {
    const count = spy.mock.calls.length
    restore()
    return count
  }
}

function nonceFor(index: number) {
  return Buffer.from(`nonce-${String(index).padStart(5, '0')}`)
    .toString('base64url')
    .padEnd(16, 'x')
}

function sealFor(
  index: number,
  messageId = `msg_${index}`,
  field = 'body',
  text = `body ${index}`
) {
  return {
    workspaceId: WORKSPACE,
    messageId,
    field,
    ckv: 1,
    nonce: nonceFor(index),
    ciphertext: Buffer.from(text).toString('base64url'),
  }
}

function messageFor(
  index: number,
  kind: 'plain' | 'sealed' | 'status' | 'served-text',
  extra: Record<string, unknown> = {}
) {
  const message: Record<string, unknown> = {
    id: `msg_${index}`,
    workspaceId: WORKSPACE,
    channelId: 'chan_1',
    sequence: index + 1,
    sender: { kind: 'user', id: `user_${index % 10}` },
    mentions: [],
    artifactIds: [],
    createdAt: '2026-10-31T10:00:00.000Z',
    updatedAt: '2026-10-31T10:00:00.000Z',
    version: 1,
    deleted: false,
    ...extra,
  }
  if (kind === 'sealed') message.bodySealed = sealFor(index)
  if (kind === 'status') {
    message.bodyStatus = {
      kind: 'lead_child',
      role: index % 2 ? 'researcher' : 'worker',
      state: index % 3 === 0 ? 'completed' : index % 3 === 1 ? 'failed' : 'cancelled',
    }
  }
  if (kind === 'served-text') message.bodyText = `server text ${index}`
  return message
}

function memoryFor(index: number, extra: Record<string, unknown> = {}) {
  return {
    id: `mem_${index}`,
    agentId: 'agent_1',
    textSealed: {
      workspaceId: WORKSPACE,
      messageId: `mem_${index}`,
      field: 'agent-memory',
      ckv: 1,
      nonce: nonceFor(index),
      ciphertext: Buffer.from(`fact ${index}`).toString('base64url'),
    },
    status: 'active',
    revision: 1,
    createdAt: '2026-10-31T10:00:00.000Z',
    updatedAt: '2026-10-31T10:00:00.000Z',
    ...extra,
  }
}

function relayMemoryEntry(id: string, textSealed: unknown) {
  return {
    id,
    agentId: 'agent_1',
    textSealed,
    status: 'active',
    revision: 1,
    createdAt: '2026-10-31T10:00:00.000Z',
    updatedAt: '2026-10-31T10:00:00.000Z',
  }
}

function countingContent(prefix = 'opened') {
  const calls = {
    open: [] as Record<string, unknown>[],
    openField: [] as [string, string, unknown][],
  }
  const content = {
    async open(body: { messageId: string; ciphertext: string }) {
      calls.open.push(body)
      return `${prefix}:${body.messageId}:${Buffer.from(body.ciphertext, 'base64url').toString()}`
    },
    async openField(recordId: string, field: string, seal: { ciphertext: string }) {
      calls.openField.push([recordId, field, seal])
      return `${prefix}:${field}:${recordId}:${Buffer.from(seal.ciphertext, 'base64url').toString()}`
    },
    async seal() {
      throw new Error('unused')
    },
  } as never
  return { content, calls }
}

async function referenceOpenedMessage(served: Record<string, unknown>, content: unknown) {
  const { bodyText: _served, ...message } = served
  const body = message as Record<string, unknown>
  if (body.bodyStatus) return { ...message, bodyText: messageStatusText(body.bodyStatus as never) }
  if (!body.bodySealed || !content) return message
  try {
    return {
      ...message,
      bodyText: await (content as { open: (seal: unknown) => Promise<string> }).open(
        body.bodySealed
      ),
    }
  } catch {
    return message
  }
}

async function referenceMemory(
  entries: readonly Record<string, unknown>[] | undefined,
  content: unknown
) {
  const open = async (stored: Record<string, unknown>) => {
    const { textSealed, ...entry } = stored as {
      textSealed?: { messageId: string; field: string }
    } & Record<string, unknown>
    if (content && textSealed?.messageId === entry.id && textSealed.field === 'agent-memory')
      try {
        return {
          ...entry,
          text: await (
            content as never as {
              openField: (id: string, field: string, seal: unknown) => Promise<string>
            }
          ).openField(entry.id as string, 'agent-memory', textSealed),
        }
      } catch {
        // Shown as unreadable below.
      }
    return { ...entry, text: '', unreadable: true }
  }
  return Promise.all((entries ?? []).map(open))
}

function referenceRuntimeNodes(nodes: readonly Record<string, unknown>[]) {
  return nodes.map(
    ({
      id,
      controlPlaneRuntimeNodeRefId,
      kind,
      displayName,
      health,
      pairingState,
      lastProofAt,
      lastSeenAt,
      platform,
      softwareVersion,
      trustMetadata,
      machine: reportedMachine,
    }) => {
      const metadata = trustMetadata as { install?: unknown } | undefined
      const install =
        metadata &&
        typeof metadata === 'object' &&
        (metadata.install === 'desktop' || metadata.install === 'server')
          ? metadata.install
          : undefined
      const reported = reportedMachine as { key?: unknown; matchedBy?: unknown } | undefined
      const machine =
        reported &&
        typeof reported === 'object' &&
        typeof reported.key === 'string' &&
        reported.key.length > 0 &&
        reported.key.length <= 200 &&
        (reported.matchedBy === 'host' ||
          reported.matchedBy === 'name' ||
          reported.matchedBy === 'single')
          ? { key: reported.key, matchedBy: reported.matchedBy }
          : undefined
      return {
        id,
        controlPlaneRuntimeNodeRefId,
        kind,
        deviceOnline: {
          state: 'unknown',
          dependency: 'control_plane.runtime_connection_discovery.device_online',
        },
        displayName,
        health,
        pairingState,
        lastProofAt,
        lastSeenAt,
        platform,
        softwareVersion,
        ...(install ? { install } : {}),
        ...(machine ? { machine } : {}),
      }
    }
  )
}

function tracked<T extends object>(
  value: T,
  counts: { copies: number; descriptors: number; gets: number }
) {
  return new Proxy(value, {
    ownKeys(target) {
      counts.copies += 1
      return Reflect.ownKeys(target)
    },
    getOwnPropertyDescriptor(target, key) {
      counts.descriptors += 1
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
    get(target, key, receiver) {
      counts.gets += 1
      return Reflect.get(target, key, receiver)
    },
  })
}

function jsonClient(json: string) {
  return createApiClient({
    baseUrl: 'https://adea.invalid/api',
    fetchImpl: async () => new Response(json, { headers: { 'content-type': 'application/json' } }),
  })
}

describe('client response projections: correctness and bounds', () => {
  test('message projections match the copy-every-time behavior and copy untouched messages zero times', async () => {
    const access = createOpenedSealAccess()
    const counts = { copies: 0, descriptors: 0, gets: 0 }
    const plain = tracked(messageFor(1, 'plain'), counts)
    const result = projectOpenedMessage(WORKSPACE, plain as never, undefined, access)
    expect(await result).toBe(plain)
    expect(counts.copies).toBe(0)
    expect(counts.descriptors).toBe(0)

    const { content, calls } = countingContent()
    const status = messageFor(2, 'status')
    expect(await projectOpenedMessage(WORKSPACE, status as never, content, access)).toEqual(
      await referenceOpenedMessage(messageFor(2, 'status'), content)
    )

    const served = messageFor(3, 'served-text', { bodyText: 'server canary' })
    const stripped = await projectOpenedMessage(WORKSPACE, served as never, undefined, access)
    expect(stripped).not.toHaveProperty('bodyText')
    expect(JSON.stringify(stripped)).not.toContain('server canary')

    const sealed = messageFor(4, 'sealed')
    const opened = await projectOpenedMessage(WORKSPACE, sealed as never, content, access)
    expect(opened.bodyText).toBe('opened:msg_4:body 4')
    expect(calls.open).toHaveLength(1)
    expect(await referenceOpenedMessage(messageFor(4, 'sealed'), content)).toEqual({
      ...messageFor(4, 'sealed'),
      bodyText: 'opened:msg_4:body 4',
    })

    const statusCounts = { copies: 0, descriptors: 0, gets: 0 }
    const statusResult = await projectOpenedMessage(
      WORKSPACE,
      tracked(messageFor(5, 'status'), statusCounts) as never,
      content,
      access
    )
    expect(statusResult.bodyText).toBe('Child researcher was cancelled.')
    expect(statusCounts.copies).toBe(0)

    const sealedCounts = { copies: 0, descriptors: 0, gets: 0 }
    const sealedResult = await projectOpenedMessage(
      WORKSPACE,
      tracked(messageFor(6, 'sealed'), sealedCounts) as never,
      content,
      access
    )
    expect(sealedResult.bodyText).toContain('opened:msg_6')
    expect(sealedCounts.copies).toBe(0)

    // Without a content key a sealed body is stripped of server text and never opened.
    const refused = countingContent()
    const keyless = await projectOpenedMessage(
      WORKSPACE,
      messageFor(7, 'sealed', { bodyText: 'server canary' }) as never,
      undefined,
      access
    )
    expect(keyless).not.toHaveProperty('bodyText')
    expect(refused.calls.open).toHaveLength(0)
  })

  test('a 5,000-item unchanged message page copies nothing and calls no map or Promise.all', async () => {
    const access = createOpenedSealAccess()
    const page = {
      messages: Array.from({ length: 5_000 }, (_, index) => messageFor(index, 'plain')),
      nextBeforeSequence: 42,
    } as never as ApiMessagePage
    const finishMap = watchArray('map')
    const finishAll = watchPromiseAll()
    const projected = projectOpenedMessagePage(WORKSPACE, page, undefined, access)
    expect(projected).toBe(page)
    expect((projected as ApiMessagePage).messages[0]).toBe(page.messages[0])
    expect((projected as ApiMessagePage).nextBeforeSequence).toBe(42)
    expect(finishMap()).toBe(0)
    expect(finishAll()).toBe(0)
  })

  test('a 5,000-item sealed page projects in place and asks content to open every body each time', async () => {
    const messages = Array.from({ length: 5_000 }, (_, index) => messageFor(index, 'sealed'))
    let json = JSON.stringify({ messages, nextBeforeSequence: 9 })
    const { content, calls } = countingContent()
    const client = createApiClient({
      baseUrl: 'https://adea.invalid/api',
      fetchImpl: async () =>
        new Response(json, { headers: { 'content-type': 'application/json' } }),
    })
    client.useMachineContent(WORKSPACE, content)

    const first = await client.listMessages(WORKSPACE, 'chan_1')
    expect(first.messages).toHaveLength(5_000)
    expect(first.messages[0]!.bodyText).toBe('opened:msg_0:body 0')
    expect(first.messages.at(-1)!.bodyText).toBe('opened:msg_4999:body 4999')
    expect(first.nextBeforeSequence).toBe(9)
    expect(calls.open).toHaveLength(5_000)

    const finishMap = watchArray('map')
    const finishAll = watchPromiseAll()
    const again = await client.listMessages(WORKSPACE, 'chan_1')
    expect(again).toEqual(first)
    expect(calls.open).toHaveLength(10_000)
    expect(finishMap()).toBe(0)
    expect(finishAll()).toBe(1)

    // Changed ciphertext opens to its new text; the rest are opened through content as well.
    messages[100] = {
      ...messages[100]!,
      bodySealed: sealFor(100, 'msg_100', 'body', 'body 100 changed'),
    }
    json = JSON.stringify({ messages, nextBeforeSequence: 9 })
    const updated = await client.listMessages(WORKSPACE, 'chan_1')
    expect(updated.messages[100]!.bodyText).toBe('opened:msg_100:body 100 changed')
    expect(updated.messages[101]!.bodyText).toBe('opened:msg_101:body 101')
    expect(calls.open).toHaveLength(15_000)
  })

  test('sealed bodies keep full-seal, content-instance, key-removal and failure semantics across refreshes', async () => {
    const messages = [messageFor(1, 'sealed'), messageFor(2, 'sealed')]
    const json = JSON.stringify({ messages })
    const { content, calls } = countingContent('first')
    const client = jsonClient(json)
    client.useMachineContent(WORKSPACE, content)

    expect((await client.listMessages(WORKSPACE, 'c')).messages[0]!.bodyText).toBe(
      'first:msg_1:body 1'
    )
    expect((await client.listMessages(WORKSPACE, 'c')).messages[0]!.bodyText).toBe(
      'first:msg_1:body 1'
    )
    expect(calls.open).toHaveLength(4)

    // A replaced content instance opens afresh with its own key, never the old plaintext.
    const replacement = countingContent('second')
    client.useMachineContent(WORKSPACE, replacement.content)
    expect((await client.listMessages(WORKSPACE, 'c')).messages[0]!.bodyText).toBe(
      'second:msg_1:body 1'
    )
    expect(replacement.calls.open).toHaveLength(2)

    // Replacing the open method on the same content object is called directly.
    replacement.content.open = async (body: { messageId: string; ciphertext: string }) =>
      `third:${body.messageId}:${Buffer.from(body.ciphertext, 'base64url').toString()}`
    expect((await client.listMessages(WORKSPACE, 'c')).messages[0]!.bodyText).toBe(
      'third:msg_1:body 1'
    )
    expect(replacement.calls.open).toHaveLength(2)

    // Removing the key hides bodies even when text was opened before: no stale plaintext leaks.
    client.useMachineContent(WORKSPACE, null)
    const keyless = await client.listMessages(WORKSPACE, 'c')
    expect(keyless.messages.every((message) => !('bodyText' in message))).toBe(true)
    expect(replacement.calls.open).toHaveLength(2)

    // A failed open is not remembered: the same seal is tried again and can then open.
    let fail = true
    const retrying = {
      async open(body: { messageId: string; ciphertext: string }) {
        if (fail) {
          fail = false
          throw new Error('unavailable')
        }
        return `retried:${body.messageId}`
      },
    } as never
    const retryClient = jsonClient(JSON.stringify({ messages: [messageFor(1, 'sealed')] }))
    retryClient.useMachineContent(WORKSPACE, retrying)
    expect(await retryClient.listMessages(WORKSPACE, 'c')).toMatchObject({
      messages: [{ id: 'msg_1' }],
    })
    const retried = await retryClient.listMessages(WORKSPACE, 'c')
    expect(retried.messages[0]!.bodyText).toBe('retried:msg_1')

    // Another workspace calls content.open itself, even with the same seal.
    const shared = countingContent('shared')
    const sharedClient = jsonClient(json)
    sharedClient.useMachineContent('wsp_one', shared.content)
    sharedClient.useMachineContent('wsp_two', shared.content)
    await sharedClient.listMessages('wsp_one', 'c')
    await sharedClient.listMessages('wsp_two', 'c')
    expect(shared.calls.open).toHaveLength(4)
  })

  test('agent memory projections match the old shape, copy nothing in place, and open every entry through content', async () => {
    const access = createOpenedSealAccess()
    const entry = memoryFor(1)
    const counts = { copies: 0, descriptors: 0, gets: 0 }
    const result = await projectOpenedMemoryEntry(
      WORKSPACE,
      tracked(entry, counts) as never,
      countingContent().content,
      access
    )
    expect(result).toMatchObject({ id: 'mem_1', text: 'opened:agent-memory:mem_1:fact 1' })
    expect(result).not.toHaveProperty('textSealed')
    expect(counts.copies).toBe(0)

    const mismatch = memoryFor(2, {
      textSealed: { ...memoryFor(2).textSealed, messageId: 'other' },
    })
    const { content, calls } = countingContent()
    const mismatchResult = await projectOpenedMemoryEntry(
      WORKSPACE,
      mismatch as never,
      content,
      access
    )
    const { textSealed: _foreign, ...mismatchEntry } = memoryFor(2)
    expect(mismatchResult).toEqual({ ...mismatchEntry, text: '', unreadable: true } as never)
    expect(calls.openField).toHaveLength(0)

    const memory = Array.from({ length: 5_000 }, (_, index) => memoryFor(index))
    const json = JSON.stringify({ memory, proposals: [memoryFor(5_000)] })
    const client = jsonClient(json)
    client.useMachineContent(WORKSPACE, content)
    const firstMemory = await client.listAgentMemory(WORKSPACE, 'agent_1')
    expect(firstMemory.memory).toHaveLength(5_000)
    expect(firstMemory.memory[0]!.text).toBe('opened:agent-memory:mem_0:fact 0')
    expect(firstMemory.proposals![0]!.text).toBe('opened:agent-memory:mem_5000:fact 5000')
    expect(calls.openField).toHaveLength(5_001)

    const finishAll = watchPromiseAll()
    const again = await client.listAgentMemory(WORKSPACE, 'agent_1')
    expect(again).toEqual(firstMemory)
    expect(calls.openField).toHaveLength(10_002)
    expect(finishAll()).toBe(2)

    // A rejected open is tried again, and a missing key makes every entry unreadable without calls.
    let fail = true
    const retrying = {
      async openField(recordId: string) {
        if (fail) {
          fail = false
          throw new Error('unavailable')
        }
        return `retried:${recordId}`
      },
    } as never
    const retryClient = jsonClient(JSON.stringify({ memory: [memoryFor(1)] }))
    retryClient.useMachineContent(WORKSPACE, retrying)
    expect((await retryClient.listAgentMemory(WORKSPACE, 'agent_1')).memory[0]).toMatchObject({
      id: 'mem_1',
      text: '',
      unreadable: true,
    })
    expect((await retryClient.listAgentMemory(WORKSPACE, 'agent_1')).memory[0]).toMatchObject({
      text: 'retried:mem_1',
    })

    const keyless = jsonClient(
      JSON.stringify({ memory: [memoryFor(1)], proposals: [memoryFor(2)] })
    )
    const finishAllKeyless = watchPromiseAll()
    const unkeyed = await keyless.listAgentMemory(WORKSPACE, 'agent_1')
    expect(unkeyed.memory[0]).toMatchObject({ text: '', unreadable: true })
    expect(unkeyed.proposals![0]).toMatchObject({ text: '', unreadable: true })
    expect(finishAllKeyless()).toBe(0)

    expect(await referenceMemory([memoryFor(1) as never], content)).toEqual([
      await projectOpenedMemoryEntry(WORKSPACE, memoryFor(1) as never, content, access),
    ])
    expect(await projectOpenedMemoryEntries(WORKSPACE, undefined, content, access)).toEqual([])
  })

  test('runtime node projection matches the spread projection and validates each field once', async () => {
    const nodes = Array.from({ length: 50 }, (_, index) => ({
      id: `node_${index}`,
      controlPlaneRuntimeNodeRefId: `rnr_${index}`,
      kind: 'local_device',
      displayName: `Node ${index}`,
      health: 'healthy',
      pairingState: 'paired',
      lastProofAt: '2026-10-31T10:00:00.000Z',
      lastSeenAt: null,
      platform: 'macOS',
      softwareVersion: '1.0.0',
      keys: [{ publicKey: 'key-canary' }],
      trustMetadata:
        index % 3 === 0
          ? { install: 'server', arbitrary: 'trust-canary' }
          : index % 3 === 1
            ? { install: 'desktop', arbitrary: 'trust-canary' }
            : { install: 'other', arbitrary: 'trust-canary' },
      machine:
        index % 2 === 0
          ? { key: `machine_${index}`, matchedBy: index % 4 === 0 ? 'host' : 'name' }
          : { key: '', matchedBy: 'host', extra: 'machine-canary' },
    }))
    const actual = projectRuntimeNodes(nodes as never)
    expect(JSON.stringify(actual)).toBe(JSON.stringify(referenceRuntimeNodes(nodes as never)))
    expect(JSON.stringify(actual)).not.toContain('canary')

    const reads = new Map<string, number>()
    const counted = new Proxy(nodes[0]!, {
      get(target, key, receiver) {
        if (typeof key === 'string') reads.set(key, (reads.get(key) ?? 0) + 1)
        return Reflect.get(target, key, receiver)
      },
    })
    projectRuntimeNodes([counted] as never)
    const expectedFields = [
      'id',
      'controlPlaneRuntimeNodeRefId',
      'kind',
      'displayName',
      'health',
      'pairingState',
      'lastProofAt',
      'lastSeenAt',
      'platform',
      'softwareVersion',
      'trustMetadata',
      'machine',
    ]
    expect([...reads.keys()].toSorted()).toEqual(expectedFields.toSorted())
    expect(Math.max(...reads.values())).toBe(1)
  })

  test('createAgent serializes its input once, and task commands build their path without filter scans', async () => {
    const bodies: string[] = []
    const client = createApiClient({
      baseUrl: 'https://adea.invalid/api',
      fetchImpl: async (_input, init) => {
        if (init?.body) bodies.push(String(init.body))
        return new Response('{}', { headers: { 'content-type': 'application/json' } })
      },
    })
    const stringify = spyOn(JSON, 'stringify')
    restores.push(() => stringify.mockRestore())
    await client.createAgent(WORKSPACE, {
      name: 'Octy',
      instructions: 'Help',
      skills: ['a'],
    } as never)
    expect(stringify.mock.calls.length).toBe(1)
    stringify.mockRestore()

    const filter = spyOn(Array.prototype, 'filter')
    restores.push(() => filter.mockRestore())
    await client.queueTask(WORKSPACE, 'task/1', {
      idempotencyKey: 'key',
      requestId: 'request',
    })
    expect(filter.mock.calls.length).toBe(0)
    filter.mockRestore()
    expect(bodies.at(-1)).toBeDefined()
  })

  test('real relay content key refresh makes an earlier memory field unreadable', async () => {
    const raw1 = await generateContentKey(1)
    const key1 = await importContentKey(raw1.ckv, raw1.raw)
    const raw2 = await generateContentKey(2)
    const key2 = await importContentKey(raw2.ckv, raw2.raw)
    let available: readonly ContentKey[] = [key1]
    const reader = createRelayContent({
      session: { contentKeys: async () => available },
      workspaceId: WORKSPACE,
    })
    const sealer1 = createRelayContent({
      session: { contentKeys: async () => [key1] },
      workspaceId: WORKSPACE,
    })
    const sealer2 = createRelayContent({
      session: { contentKeys: async () => [key2] },
      workspaceId: WORKSPACE,
    })
    const oldSeal = await sealer1.sealRecord('mem_old', 'agent-memory', 'old fact')
    const newSeal = await sealer2.sealRecord('mem_new', 'agent-memory', 'new fact')
    const oldEntry = relayMemoryEntry('mem_old', oldSeal)
    const newEntry = relayMemoryEntry('mem_new', newSeal)
    let response = JSON.stringify({ memory: [oldEntry], proposals: [] })
    const client = createApiClient({
      baseUrl: 'https://adea.invalid/api',
      fetchImpl: async () =>
        new Response(response, { headers: { 'content-type': 'application/json' } }),
    })
    client.useMachineContent(WORKSPACE, reader)
    expect((await client.listAgentMemory(WORKSPACE, 'agent_1')).memory[0]).toMatchObject({
      id: 'mem_old',
      text: 'old fact',
    })

    available = [key2]
    response = JSON.stringify({ memory: [newEntry], proposals: [] })
    expect((await client.listAgentMemory(WORKSPACE, 'agent_1')).memory[0]).toMatchObject({
      id: 'mem_new',
      text: 'new fact',
    })
    await expect(reader.openField('mem_old', 'agent-memory', oldSeal)).rejects.toThrow(
      'RELAY_CONTENT_KEY_UNAVAILABLE'
    )

    response = JSON.stringify({ memory: [oldEntry], proposals: [] })
    const afterRefresh = await client.listAgentMemory(WORKSPACE, 'agent_1')
    expect(afterRefresh.memory[0]).toMatchObject({ id: 'mem_old', text: '', unreadable: true })
    expect(afterRefresh.memory[0]).not.toHaveProperty('textSealed')
  })

  test('real relay content eviction and key refresh hide an earlier message body', async () => {
    const raw1 = await generateContentKey(1)
    const key1 = await importContentKey(raw1.ckv, raw1.raw)
    const raw2 = await generateContentKey(2)
    const key2 = await importContentKey(raw2.ckv, raw2.raw)
    let available: readonly ContentKey[] = [key1]
    const reader = createRelayContent({
      session: { contentKeys: async () => available },
      workspaceId: WORKSPACE,
    })
    const sealer1 = createRelayContent({
      session: { contentKeys: async () => [key1] },
      workspaceId: WORKSPACE,
    })
    const sealer2 = createRelayContent({
      session: { contentKeys: async () => [key2] },
      workspaceId: WORKSPACE,
    })
    const oldSeal = await sealer1.seal('msg_old', 'body', 'old body')
    const relayMessage = (
      id: string,
      bodySealed: unknown,
      extra: Record<string, unknown> = {}
    ) => ({
      ...messageFor(0, 'plain', extra),
      id,
      workspaceId: WORKSPACE,
      bodySealed,
    })
    let response = JSON.stringify({ messages: [relayMessage('msg_old', oldSeal)] })
    const client = createApiClient({
      baseUrl: 'https://adea.invalid/api',
      fetchImpl: async () =>
        new Response(response, { headers: { 'content-type': 'application/json' } }),
    })
    client.useMachineContent(WORKSPACE, reader)
    expect((await client.listMessages(WORKSPACE, 'c')).messages[0]!.bodyText).toBe('old body')

    const seals = await Promise.all(
      Array.from({ length: 2_100 }, (_, index) =>
        sealer1.seal(`msg_page_${index}`, 'body', `page body ${index}`)
      )
    )
    for (let page = 0; page < 21; page += 1) {
      const pageSeals = seals.slice(page * 100, (page + 1) * 100)
      response = JSON.stringify({
        messages: pageSeals.map((bodySealed, index) =>
          relayMessage(`msg_page_${page * 100 + index}`, bodySealed)
        ),
      })
      const result = await client.listMessages(WORKSPACE, 'c')
      expect(result.messages).toHaveLength(100)
      expect(result.messages[0]!.bodyText).toBe(`page body ${page * 100}`)
    }

    available = [key2]
    const newSeal = await sealer2.seal('msg_new', 'body', 'new body')
    response = JSON.stringify({ messages: [relayMessage('msg_new', newSeal)] })
    expect((await client.listMessages(WORKSPACE, 'c')).messages[0]!.bodyText).toBe('new body')
    await expect(reader.open(oldSeal)).rejects.toThrow('RELAY_CONTENT_KEY_UNAVAILABLE')

    response = JSON.stringify({
      messages: [relayMessage('msg_old', oldSeal, { bodyText: 'server canary' })],
    })
    const hidden = await client.listMessages(WORKSPACE, 'c')
    expect('bodyText' in hidden.messages[0]!).toBe(false)
    expect(JSON.stringify(hidden)).not.toContain('server canary')
  })
})
