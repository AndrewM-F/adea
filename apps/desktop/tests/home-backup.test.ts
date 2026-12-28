// The Home backup of real conversations: what the service keeps goes into the encrypted file, and a
// file that was made can be restored.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RuntimeEvent, RuntimeSession } from '../../../packages/types/src/dev-runtime'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createDeviceLocalAgent } from '../shell/src/local-agent'
import { localAgentStorePath, openLocalAgentStore } from '../shell/src/local-agent/store'
import { standInEngine } from './support/engine-stand-in'

const WORKSPACE = 'wrk_personal'
const PROJECT = '11111111-1111-4111-8111-111111111111'
const PASSPHRASE = 'a long enough passphrase'
const scope = { accountId: 'owner', workspaceId: WORKSPACE, runtimeNodeId: 'node' }
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function home(said: readonly string[] = []) {
  const dataDir = mkdtempSync(join(tmpdir(), 'home-backup-'))
  dirs.push(dataDir)
  const local = createDeviceLocalAgent({
    dataDir,
    credentialStore: createInMemoryVaultKeyStore(),
    host: () => undefined,
    roamTurns: standInEngine(),
    authorizeProjects: async () => () => {},
    authorizeProjectConversations: async () => ({ scope, assertCurrent() {} }),
    deviceHomeHistory: () => ({
      projects: [],
      sessions: said.length
        ? [
            {
              id: 'dev',
              projectId: PROJECT,
              scope,
              displayName: 'Dev',
            } as unknown as RuntimeSession,
          ]
        : [],
      events: said.map(
        (text) =>
          ({
            runtimeSessionId: 'dev',
            kind: 'turn.assistant_message',
            payload: { text },
          }) as unknown as RuntimeEvent
      ),
    }),
  })
  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await local.request({ method, path: `/v1/workspaces/${WORKSPACE}${path}`, body })
    if (!answer.handled) throw new Error(`unhandled ${method} ${path}`)
    return answer.body as any
  }
  const backup = async (operation: string, file?: string) =>
    (await local.backup({
      operation,
      workspaceId: WORKSPACE,
      passphrase: PASSPHRASE,
      file,
    })) as any
  return {
    dataDir,
    local,
    call,
    backup,
    async chat() {
      const { lead } = await call('GET', '/agents/lead')
      return (await call('POST', '/channels', { kind: 'direct_agent', agentId: lead.id })).channel
        .id as string
    },
    say: async (chat: string, id: string, text: string, more = {}) =>
      call('POST', `/channels/${chat}/messages`, {
        messageId: id,
        bodySealed: await local.content.seal(id, 'body', text),
        ...more,
      }),
    async texts(chat: string) {
      const { messages } = await call('GET', `/channels/${chat}/messages?limit=100`)
      return Promise.all(
        messages.map((message: any) =>
          message.bodySealed ? local.content.open(message.bodySealed) : null
        )
      )
    },
  }
}

/** What a fresh Home shows for `chat` after `file` is restored there. */
async function restored(file: string, chat: string) {
  const fresh = home()
  await fresh.backup('restore', file)
  return fresh.texts(chat)
}

describe('the Home backup', () => {
  test('holds the answers in a chat, not only what the person said', async () => {
    const from = home()
    const chat = await from.chat()
    await from.say(chat, 'ask', 'What is new?')
    const store = openLocalAgentStore(localAgentStorePath(from.dataDir))
    const stamp = new Date().toISOString()
    store.appendMessage({
      id: 'reply',
      channelId: chat,
      sender: { kind: 'agent', agentId: 'agent' },
      // As a finished turn is published: sealed for the question it answers.
      bodySealed: {
        workspaceId: from.local.localWorkspaceId(),
        messageId: 'ask',
        field: 'answer',
        ...(await from.local.content.sealField('ask', 'answer', 'Two releases.')),
      },
      bodyStatus: null,
      mentions: [],
      replyToMessageId: null,
      threadRootMessageId: null,
      createdAt: stamp,
      updatedAt: stamp,
      idempotencyKey: 'answer:ask',
    })
    store.close()
    const { file } = await from.backup('export')
    expect(await restored(file, chat)).toEqual(['What is new?', 'Two releases.'])
  })

  test('that was made can always be restored, however long its text or its stand-ins are', async () => {
    const from = home()
    const chat = await from.chat()
    const long = 'word '.repeat(40_000)
    await from.say(chat, 'long', long)
    // Each path becomes a longer stand-in, so the text in the file outgrows what was written.
    await from.say(chat, 'paths', '/a '.repeat(30_000))
    await from.say(chat, 'last', 'Done.', { replyToMessageId: 'gone' })
    const texts = (await restored((await from.backup('export')).file, chat)) as string[]
    expect(texts.join('')).toBe(`${long}${'[private path] '.repeat(30_000)}Done.`)
  })

  test('keeps long Dev transcripts, which no single seal holds', async () => {
    const said = Array.from({ length: 12 }, (_, at) => `${at} `.repeat(70_000))
    const from = home(said)
    await from.call('POST', '/projects', { id: PROJECT, name: 'Project', iconKey: 'folder' })
    const fresh = home()
    await fresh.backup('restore', (await from.backup('export')).file)
    const [session] = (await fresh.backup('history')).sessions
    expect(session.transcript.map((line: any) => line.text).join('')).toBe(said.join(''))
  })

  test('is made around a damaged message, which is blank there and counted', async () => {
    const from = home()
    const chat = await from.chat()
    for (const id of ['one', 'two', 'three', 'four']) await from.say(chat, id, `say ${id}`)
    const db = new Database(localAgentStorePath(from.dataDir))
    db.exec(`UPDATE messages SET body_sealed = '{"ckv":1' WHERE id = 'two'`)
    db.exec(
      `UPDATE messages SET body_sealed = replace(body_sealed, '"ciphertext":"', '"ciphertext":"AAAA') WHERE id = 'three'`
    )
    const { file, unreadableMessages } = await from.backup('export')
    expect(unreadableMessages).toBe(2)
    expect(await restored(file, chat)).toEqual(['say one', null, null, 'say four'])
    // With nothing left that opens, the key is wrong: an empty file is not a backup.
    db.exec(
      `UPDATE messages SET body_sealed = replace(body_sealed, '"ciphertext":"', '"ciphertext":"AAAA')`
    )
    db.close()
    await expect(from.backup('export')).rejects.toThrow()
  })

  test('is made around a damaged field of any record, with every message in it', async () => {
    const from = home()
    await from.call('POST', '/projects', { id: PROJECT, name: 'Project', iconKey: 'folder' })
    const chat = await from.chat()
    for (const id of ['one', 'two']) await from.say(chat, id, `say ${id}`, { leadTurn: false })
    await from.call('GET', '/channels')
    const db = new Database(localAgentStorePath(from.dataDir))
    for (const [table, columns] of Object.entries({
      projects: ['summary'],
      project_channel_bindings: ['binding'],
      channels: ['kind', 'lifecycle_state', 'visibility', 'sort_order', 'created_at', 'updated_at'],
      messages: ['sender', 'mentions', 'reply_to_message_id', 'edited_at', 'created_at'],
    }))
      for (const column of columns)
        for (const left of ['cut sho', '{}']) {
          const before = db.query(`SELECT rowid, ${column} AS value FROM ${table}`).all() as {
            rowid: number
            value: string
          }[]
          db.query(`UPDATE ${table} SET ${column} = ?`).run(left)
          const { file } = await from.backup('export')
          expect([column, await restored(file, chat)]).toEqual([column, ['say one', 'say two']])
          for (const { rowid, value } of before)
            db.query(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(value, rowid)
        }
    db.close()
  })
})
