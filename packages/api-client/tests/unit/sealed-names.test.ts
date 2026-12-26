import { describe, expect, test } from 'bun:test'

import { importContentKey } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  isSealedText,
  parseSealedText,
  type ReadableNamesPage,
  type ResealedNames,
} from '@adea-ai/types'

import { AgentHqApiClient, ApiClientError, MachineNotConnectedError } from '../../src/index'
import { createRelayContent } from '../../src/relay-content'
import { sealedNamesAnswer } from '../fixtures/sealed-names'

const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const TASK = '33333333-3333-4333-8333-333333333333'
const CHANNEL = '22222222-2222-4222-8222-222222222222'
const command = { idempotencyKey: 'k', requestId: 'r' }

/** What Adea answers a write with: the record as it was sent. */
const stored = (body: Record<string, unknown>): unknown => ({
  task: { ...body, id: body.id ?? TASK },
  channel: { ...body, id: body.channelId ?? CHANNEL },
  artifact: body,
})

async function world(
  options: { ready?: boolean | (() => Response); key?: boolean; workspaceId?: string } = {}
) {
  const key = await importContentKey(1, crypto.getRandomValues(new Uint8Array(32)))
  let reads = 0
  const content = createRelayContent({
    session: {
      contentKeys: async () => {
        reads += 1
        return [key]
      },
    } as never,
    workspaceId: options.workspaceId ?? 'wsp_control_plane',
  })
  const sent: {
    path: string
    search: string
    method: string
    body: Record<string, unknown>
  }[] = []
  let asked = 0
  let accept: string | null = null
  let answer: (body: Record<string, unknown>) => unknown = stored
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async (input, init) => {
      accept = new Headers(init?.headers).get('accept')
      const { ready = true } = options
      if (sealedNamesAnswer(input)) {
        asked += 1
        return typeof ready === 'function' ? ready() : sealedNamesAnswer(input, ready)!
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      const { pathname, search } = new URL(String(input))
      sent.push({ path: pathname, search, method: init?.method ?? 'GET', body })
      return Response.json(answer(body))
    },
  })
  if (options.key !== false) client.useMachineContent(WORKSPACE, content)
  return {
    client,
    content,
    sent,
    asked: () => asked,
    accept: () => accept,
    keyReads: () => reads,
    answerWith: (next: typeof answer) => {
      answer = next
    },
  }
}

describe('names in a workspace whose machines all open sealed names', () => {
  test('a new task is sealed for the id chosen here, and reads back opened', async () => {
    const { client, sent, accept, asked } = await world()
    const { task } = await client.createTask(
      WORKSPACE,
      { title: ' Canary title ', objective: 'Canary objective' },
      command
    )
    const { body } = sent[0]!
    expect(JSON.stringify(body)).not.toContain('Canary')
    expect(parseSealedText(body.title as string)).toMatchObject({
      field: 'task-title',
      recordId: body.id,
      ckv: 1,
    })
    expect(parseSealedText(body.objective as string)).toMatchObject({
      field: 'task-objective',
      recordId: body.id,
    })
    expect(task).toMatchObject({ title: 'Canary title', objective: 'Canary objective' })
    expect(accept()).toBe('application/json;adea-sealed-text=1')
    await client.createTask(WORKSPACE, { title: 'Second' }, command)
    // Every try has an id and a seal of its own, and Adea is asked once.
    expect(sent[1]!.body.id).not.toBe(body.id)
    expect(asked()).toBe(1)
  })

  test('edits, checks, conversations and artifacts are sealed for the record they change', async () => {
    const { client, sent } = await world()
    await client.updateTask(WORKSPACE, TASK, { title: 'Canary', priority: 'high' }, command)
    await client.updateTask(WORKSPACE, TASK, { priority: 'low' }, command)
    await client.setTaskFollowUp(
      WORKSPACE,
      TASK,
      { op: 'schedule', id: CHANNEL, title: 'Canary', dueAt: '2026-12-26T09:00:00.000Z' },
      command
    )
    await client.updateChannel(WORKSPACE, CHANNEL, { title: 'Canary' }, 1)
    await client.updateChannel(WORKSPACE, CHANNEL, { visibility: 'workspace' }, 1)
    const topic = { agentId: 'a', idempotencyKey: 'topic', title: 'Canary' }
    await client.createDirectAgentTopic(WORKSPACE, topic)
    await client.createDirectAgentChannel(WORKSPACE, 'a')
    await client.createArtifact(WORKSPACE, { filename: 'Canary.md' } as never)
    expect(JSON.stringify(sent)).not.toContain('Canary')
    const of = (index: number, name: string) =>
      parseSealedText(sent[index]!.body[name] as string) ?? undefined
    expect(of(0, 'title')).toMatchObject({ field: 'task-title', recordId: TASK })
    expect(sent[0]!.body.priority).toBe('high')
    expect(sent[1]!.body).toEqual({ priority: 'low' })
    expect(of(2, 'title')).toMatchObject({ field: 'task-follow-up', recordId: TASK })
    expect(of(3, 'title')).toMatchObject({ field: 'channel-title', recordId: CHANNEL })
    expect(sent[4]!.body).toEqual({ visibility: 'workspace' })
    expect(of(5, 'title')).toMatchObject({ recordId: sent[5]!.body.channelId })
    // The app's own words for an Agent's default conversation name nothing private.
    expect(sent[6]!.body).toEqual({
      agentId: 'a',
      kind: 'direct_agent',
      title: 'Direct conversation',
    })
    expect(of(7, 'filename')).toMatchObject({
      field: 'artifact-name',
      recordId: sent[7]!.body.id,
    })
  })

  test('a group sent again names the same conversation, which its grants are bound to', async () => {
    const { client, sent } = await world()
    const input = { idempotencyKey: 'group-1', title: 'Canary' }
    await client.createGroupChannel(WORKSPACE, input)
    await client.createGroupChannel(WORKSPACE, input)
    // `group-grant-issuer.ts` derives the same id for a request that names none.
    const hex = new Bun.CryptoHasher('sha256').update(`group\n${WORKSPACE}\ngroup-1`).digest('hex')
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
    expect(sent.map(({ body }) => body.channelId)).toEqual([id, id])
    expect(sent.every(({ body }) => isSealedText(body.title))).toBe(true)
  })

  test('a session without the workspace key writes no name, readable or not', async () => {
    const { client, sent } = await world({ key: false })
    await expect(client.createTask(WORKSPACE, { title: 'x' }, command)).rejects.toBeInstanceOf(
      MachineNotConnectedError
    )
    await expect(
      client.updateChannel(WORKSPACE, CHANNEL, { title: 'x' }, 1)
    ).rejects.toBeInstanceOf(MachineNotConnectedError)
    expect(sent).toEqual([])
  })

  test('a text over its limit is refused here, where it can still be read', async () => {
    const { client, sent } = await world()
    await expect(
      client.updateChannel(WORKSPACE, CHANNEL, { title: 'x'.repeat(121) }, 1)
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' })
    expect(sent).toEqual([])
  })
})

describe('whether a workspace seals its names', () => {
  test('until every machine opens them, names are written as before', async () => {
    const { client, sent, asked } = await world({ ready: false })
    await client.createTask(WORKSPACE, { title: 'Plain' }, command)
    await client.updateChannel(WORKSPACE, CHANNEL, { title: 'Plain' }, 1)
    expect(sent.map(({ body }) => body)).toEqual([{ title: 'Plain' }, { title: 'Plain' }])
    expect(asked()).toBe(1)
  })

  test('a server with no relay, or from before sealed names, takes them readable', async () => {
    for (const answer of [
      () => Response.json({ code: 'relay_not_configured' }, { status: 503 }),
      () => Response.json({ code: 'workspace_unavailable' }, { status: 404 }),
      () => Response.json({ keyring: null, approvers: [] }),
    ]) {
      const { client, sent } = await world({ ready: answer })
      await client.updateChannel(WORKSPACE, CHANNEL, { title: 'Plain' }, 1)
      expect(sent[0]!.body).toEqual({ title: 'Plain' })
    }
  })

  test('an unanswered question stops the write instead of sending the name readable', async () => {
    const { client, sent } = await world({
      ready: () => Response.json({ code: 'workspace_unavailable' }, { status: 503 }),
    })
    await expect(
      client.updateChannel(WORKSPACE, CHANNEL, { title: 'Secret' }, 1)
    ).rejects.toBeInstanceOf(ApiClientError)
    expect(sent).toEqual([])
  })

  test('Adea saying it cannot tell now stops the write too', async () => {
    const { client, sent } = await world({
      ready: () => Response.json({ keyring: {}, approvers: [], sealedNames: null }),
    })
    await expect(
      client.updateChannel(WORKSPACE, CHANNEL, { title: 'Secret' }, 1)
    ).rejects.toBeInstanceOf(ApiClientError)
    expect(sent).toEqual([])
  })

  test('a yes holds after a reload, and names from another workspace are not one', async () => {
    const kept = new Map<string, string>()
    const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => kept.set(key, value),
      },
    })
    try {
      // A restored workspace with no machine lists names nothing here opens: it can be renamed.
      const restored = await world({ ready: false, key: false })
      const title = `adea-sealed:1:channel-title:${CHANNEL}:1:${'n'.repeat(16)}:Y2FuYXJ5`
      restored.answerWith(() => [{ id: CHANNEL, title }])
      await restored.client.listChannels(WORKSPACE)
      await restored.client.updateChannel(WORKSPACE, CHANNEL, { title: 'Plain' }, 1)
      expect(restored.sent[1]!.body).toEqual({ title: 'Plain' })

      const first = await world()
      await first.client.updateChannel(WORKSPACE, CHANNEL, { title: 'Canary' }, 1)
      const reloaded = await world({ ready: false })
      await reloaded.client.updateChannel(WORKSPACE, CHANNEL, { title: 'Canary' }, 1)
      expect(isSealedText(reloaded.sent[0]!.body.title)).toBe(true)
    } finally {
      if (before) Object.defineProperty(globalThis, 'localStorage', before)
      else Reflect.deleteProperty(globalThis, 'localStorage')
    }
  })

  test('a workspace seen to hold a sealed name never goes back to readable ones', async () => {
    const sealing = await world()
    await sealing.client.updateChannel(WORKSPACE, CHANNEL, { title: 'Canary' }, 1)
    const title = sealing.sent[0]!.body.title
    const { client, sent, answerWith, asked } = await world({ ready: false })
    answerWith(() => [{ id: CHANNEL, title }])
    // Sealed under a key this session does not hold.
    expect(await client.listChannels(WORKSPACE)).toMatchObject([
      { title: 'Private conversation', unopened: true },
    ])
    await client.updateChannel(WORKSPACE, CHANNEL, { title: 'Canary two' }, 1)
    expect(isSealedText(sent[1]!.body.title)).toBe(true)
    expect(asked()).toBe(0)
  })
})

test('a list opens each name once however often it is read, and asks for a missing key once', async () => {
  const { client, sent, answerWith, keyReads } = await world()
  await client.updateChannel(WORKSPACE, CHANNEL, { title: 'Canary' }, 1)
  const title = sent[0]!.body.title as string
  answerWith(() => [{ id: CHANNEL, title }])
  await client.listChannels(WORKSPACE)
  await client.listChannels(WORKSPACE)
  expect(keyReads()).toBe(1)
  const missing = title.replace(`${CHANNEL}:1:`, `${CHANNEL}:2:`)
  answerWith(() => Array.from({ length: 20 }, () => ({ id: CHANNEL, title: missing })))
  const listed = await client.listChannels(WORKSPACE)
  expect(listed.every(({ unopened }) => unopened)).toBe(true)
  expect(keyReads()).toBe(2)
})

test('an export keeps every name sealed', async () => {
  const { client, sent, answerWith } = await world()
  await client.updateChannel(WORKSPACE, CHANNEL, { title: 'Canary' }, 1)
  const document = { content: { channels: [{ channelId: CHANNEL, title: sent[0]!.body.title }] } }
  answerWith(() => document)
  expect(JSON.parse((await client.exportWorkspace(WORKSPACE)).text)).toEqual(document)
})

describe('names Adea stored before the workspace sealed them', () => {
  const pages: Record<string, ReadableNamesPage> = {
    '': {
      records: [{ kind: 'channel', id: CHANNEL, version: 3, title: ' Canary chat ' }],
      next: `channel:${CHANNEL}`,
    },
    [`channel:${CHANNEL}`]: { records: [], next: `task:${TASK}` },
    [`task:${TASK}`]: {
      records: [
        {
          kind: 'task',
          id: TASK,
          version: 2,
          title: 'Canary title',
          objective: 'Canary objective',
          followUps: [{ id: CHANNEL, title: 'Canary check' }],
        },
        // Written before today's limit: it stays, and stops nothing after it.
        { kind: 'task', id: CHANNEL, version: 1, title: 'Canary'.repeat(100) },
        { kind: 'task', id: WORKSPACE, version: 4 },
        {
          kind: 'artifact',
          id: TASK,
          version: 1,
          filename: 'Canary.md',
          details: { summary: 'Canary summary' },
        },
      ],
      next: null,
    },
  }

  test('are read page by page and written back sealed, each for its own record', async () => {
    const { client, content, sent, answerWith } = await world()
    answerWith((body) =>
      body.records
        ? { sealed: (body.records as unknown[]).length }
        : pages[new URL(`https://adea.test${sent.at(-1)!.search}`).searchParams.get('after') ?? '']
    )
    expect(await client.sealStoredNames(WORKSPACE)).toBe(4)
    const written = sent.filter(({ method }) => method === 'POST').map(({ body }) => body)
    expect(JSON.stringify(written)).not.toContain('Canary')
    const records = written.flatMap((page) => page.records as ResealedNames[])
    expect(records.map(({ kind, id, version }) => [kind, id, version])).toEqual([
      ['channel', CHANNEL, 3],
      ['task', TASK, 2],
      ['task', WORKSPACE, 4],
      ['artifact', TASK, 1],
    ])
    const open = (text: string | undefined) => {
      const seal = parseSealedText(text!)!
      return content.openRecord(seal.recordId, seal.field, seal)
    }
    const [channel, task, , artifact] = records
    expect(await open(channel!.title)).toBe('Canary chat')
    expect(await open(task!.title)).toBe('Canary title')
    expect(await open(task!.objective)).toBe('Canary objective')
    expect(task!.followUps![0]!.id).toBe(CHANNEL)
    expect(await open(task!.followUps![0]!.title)).toBe('Canary check')
    expect(await open(artifact!.filename)).toBe('Canary.md')
    expect(JSON.parse((await open(artifact!.details))!)).toEqual({ summary: 'Canary summary' })
  })

  test('are not even asked for while the workspace writes names readable', async () => {
    const { client, sent } = await world({ ready: false })
    expect(await client.sealStoredNames(WORKSPACE)).toBe(0)
    expect(sent).toEqual([])
  })

  test('stay readable when what was sealed does not open again here', async () => {
    const { client, content, sent, answerWith } = await world()
    answerWith(() => pages[''])
    content.openRecord = async () => undefined
    await expect(client.sealStoredNames(WORKSPACE)).rejects.toThrow('SEALED_NAME_UNREADABLE')
    expect(sent.map(({ method }) => method)).toEqual(['GET'])
  })
})
