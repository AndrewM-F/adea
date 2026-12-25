// The old conversations of this machine, read from a closed copy with nothing else running.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { constants, Database } from 'bun:sqlite'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createDeviceLocalAgent } from '../shell/src/local-agent'
import { createDeviceLegacyArchive } from '../shell/src/local-agent/archive-host'
import { localAgentStorePath, openLocalAgentStore } from '../shell/src/local-agent/store'

const WORKSPACE = 'wrk_personal'
const base = `/v1/workspaces/${WORKSPACE}`
const STAMP = '2026-11-03T00:00:00.000Z'
const scope = { accountId: 'owner', workspaceId: WORKSPACE, runtimeNodeId: 'node' }
const folders: string[] = []

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

function machine() {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-archive-')))
  folders.push(dataDir)
  const credentialStore = createInMemoryVaultKeyStore()
  return { dataDir, credentialStore }
}
type Machine = ReturnType<typeof machine>

const archiveOf = (
  { dataDir, credentialStore }: Machine,
  options: Partial<Parameters<typeof createDeviceLegacyArchive>[0]> = {}
) =>
  createDeviceLegacyArchive({
    dataDir,
    credentialStore,
    assertReadable: () => {},
    projects: async () => ({ scope, assertCurrent: () => {} }),
    ...options,
  })

async function read(archive: ReturnType<typeof archiveOf>, path: string, method = 'GET') {
  const answer = await archive.request({ method, path: `${base}${path}` })
  if (!answer.handled) throw new Error('unhandled')
  return answer as { status: number; body: any }
}

/** Conversations as the live service leaves them: sealed with this device's own key. */
async function converse(on: Machine) {
  const local = createDeviceLocalAgent({ ...on, host: () => undefined })
  const store = openLocalAgentStore(localAgentStorePath(on.dataDir))
  const channel = (id: string, more = {}) => ({
    id,
    kind: 'direct_agent' as const,
    title: `Title ${id}`,
    agentId: 'agent',
    version: 1,
    lifecycleState: 'active' as const,
    visibility: 'participants' as const,
    sortOrder: 0,
    createdAt: STAMP,
    updatedAt: STAMP,
    idempotencyKey: null,
    ...more,
  })
  const message = (id: string, more: object) =>
    store.appendMessage({
      id,
      channelId: 'chat',
      sender: { kind: 'user', userId: 'owner' },
      bodySealed: null,
      bodyStatus: null,
      mentions: [],
      replyToMessageId: null,
      threadRootMessageId: null,
      createdAt: STAMP,
      updatedAt: STAMP,
      idempotencyKey: null,
      ...more,
    } as never)
  store.insertChannel(channel('chat') as never)
  store.insertChannel(channel('done', { lifecycleState: 'archived' }) as never)
  message('ask', { bodySealed: await local.content.seal('ask', 'prompt', 'What is new?') })
  const answer = await local.content.seal('ask', 'prompt', 'unused')
  message('reply', {
    sender: { kind: 'agent', agentId: 'agent' },
    bodySealed: {
      workspaceId: answer.workspaceId,
      messageId: 'ask',
      field: 'answer',
      ...(await local.content.sealField('ask', 'answer', 'Nothing yet.')),
    },
  })
  message('restored', {
    sender: { kind: 'agent', agentId: 'agent' },
    bodySealed: {
      workspaceId: answer.workspaceId,
      messageId: 'restored',
      field: 'answer',
      ...(await local.content.sealField('restored', 'answer', 'From a backup.')),
    },
  })
  message('note', { bodySealed: await local.content.seal('note', 'body', 'A note.') })
  return { store, channel, message }
}

/** Moves what is only in the log into the store. The writer of `converse` stays open until it is
 * collected, and its close would do so in the middle of a test. */
function settle({ dataDir }: Machine) {
  const store = new Database(localAgentStorePath(dataDir))
  store.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  store.close()
}

/** SQLite as macOS builds it: closing the last connection keeps the log's files, unless the
 * connection was told otherwise. */
function likeMacos(): Disposable {
  const { exec, fileControl } = Database.prototype
  const told = new WeakSet<Database>()
  const spies = [
    spyOn(Database.prototype, 'fileControl').mockImplementation(function (
      this: Database,
      ...args: any[]
    ) {
      told.add(this)
      return (fileControl as any).apply(this, args)
    } as never),
    spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, ...args: any[]) {
      if (!told.has(this)) this.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1)
      return (exec as any).apply(this, args)
    } as never),
  ]
  return { [Symbol.dispose]: () => spies.forEach((spy) => spy.mockRestore()) }
}

/** The same device with its last copy and without its store, which no earlier writer can reach. */
function storeLost({ dataDir, credentialStore }: Machine): Machine {
  const on = { ...machine(), credentialStore }
  const folder = join('local-agent', 'archive')
  cpSync(join(dataDir, folder), join(on.dataDir, folder), { recursive: true })
  return on
}

const texts = (body: any) => body.value.messages.map((each: any) => [each.id, each.text])

describe('old conversations on this machine', () => {
  test('are listed and opened with their own IDs, in order, with nothing else running', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    const archive = archiveOf(on)
    const list = await read(archive, '/channels')
    expect(list.status).toBe(200)
    expect(list.body.value.map((each: any) => [each.id, each.lifecycleState])).toEqual([
      ['chat', 'active'],
      ['done', 'archived'],
    ])
    // Its agent has no record, which is so for the lead alone.
    expect(list.body.value[0].agentName).toBe('Octy')
    const first = await read(archive, '/channels/chat/messages?limit=2')
    expect(texts(first.body)).toEqual([
      ['ask', 'What is new?'],
      ['reply', 'Nothing yet.'],
    ])
    expect(first.body.value.more).toBe(true)
    const after = first.body.value.messages.at(-1).sequence
    const rest = await read(archive, `/channels/chat/messages?afterSequence=${after}`)
    expect(texts(rest.body)).toEqual([
      ['restored', 'From a backup.'],
      ['note', 'A note.'],
    ])
    expect((await read(archive, '/messages/reply')).body.value.text).toBe('Nothing yet.')
    expect(JSON.stringify(rest.body)).not.toContain('ciphertext')
  })

  test('keep the name of each agent and count the replies under a message', async () => {
    const on = machine()
    const { store, message } = await converse(on)
    store.insertAgent({
      id: 'agent',
      name: 'Release helper',
      roleSummary: null,
      lifecycleState: 'archived',
      revision: 1,
      createdAt: STAMP,
      updatedAt: STAMP,
      idempotencyKey: null,
    } as never)
    message('under', { threadRootMessageId: 'ask', sender: { kind: 'agent', agentId: 'lead' } })
    store.close()
    const archive = archiveOf(on)
    const { value } = (await read(archive, '/channels/chat/messages')).body
    expect(value.messages.map((each: any) => [each.id, each.senderName, each.replies])).toEqual([
      ['ask', undefined, 1],
      ['reply', 'Release helper', 0],
      ['restored', 'Release helper', 0],
      ['note', undefined, 0],
    ])
    // The lead never had a record of its own.
    expect((await read(archive, '/messages/under')).body.value.senderName).toBe('Octy')
  })

  test('never write to the store, and refuse every change', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    settle(on)
    const path = localAgentStorePath(on.dataDir)
    const before = readFileSync(path)
    const archive = archiveOf(on)
    await read(archive, '/channels')
    expect((await read(archive, '/channels', 'POST')).status).toBe(405)
    expect((await read(archive, '/messages/ask', 'DELETE')).status).toBe(405)
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  test('copy again only after the store changed, and keep one copy', async () => {
    const on = machine()
    const { store, message } = await converse(on)
    const folder = join(on.dataDir, 'local-agent', 'archive')
    const copies = () => readdirSync(folder).filter((name) => name.endsWith('.sqlite'))
    const archive = archiveOf(on)
    await read(archive, '/channels')
    const [made] = copies()
    await read(archiveOf(on), '/channels')
    expect(copies()).toEqual([made!])
    // Still only in the store's write-ahead log, since the writer is open.
    message('late', {})
    expect((await read(archive, '/messages/late')).status).toBe(404)
    await read(archive, '/channels')
    expect((await read(archive, '/messages/late')).status).toBe(200)
    expect(copies()).toHaveLength(1)
    expect(copies()).not.toEqual([made!])
    store.close()
  })

  test('show what changed later at the next look, with several reads at once', async () => {
    const on = machine()
    const { store, message } = await converse(on)
    const archive = archiveOf(on, { lookMs: 0 })
    await read(archive, '/channels')
    await Bun.sleep(60)
    for (const id of ['late', 'later']) {
      message(id, {})
      await Bun.sleep(5)
      const answers = await Promise.all(
        ['/channels', `/messages/${id}`, `/messages/${id}`].map((path) => read(archive, path))
      )
      expect(answers.map(({ status }) => status)).toEqual([200, 200, 200])
      await Bun.sleep(300)
    }
    store.close()
  })

  test('do not hold the app up while a long history is copied', async () => {
    const on = machine()
    const { store, message } = await converse(on)
    // Enough for a copy that is hashed in pieces.
    const text = 'x'.repeat(200_000)
    for (let at = 0; at < 150; at += 1)
      message(`long-${at}`, { bodyStatus: null, mentions: [{ kind: 'user', userId: text }] })
    store.close()
    let longest = 0
    let last = performance.now()
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - last)
      last = performance.now()
    }, 1)
    const archive = archiveOf(on)
    expect((await read(archive, '/channels')).status).toBe(200)
    const settled = longest
    clearInterval(timer)
    expect(settled).toBeLessThan(1_000)
    // Known now: a second look at the same copy hashes nothing.
    expect((await read(archiveOf(on), '/messages/note')).status).toBe(200)
  })

  test('are not copied again by reading a store that nobody has open', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    settle(on)
    const folder = join(on.dataDir, 'local-agent', 'archive')
    await read(archiveOf(on), '/channels')
    const made = readdirSync(folder).toSorted()
    await read(archiveOf(on), '/channels')
    expect(readdirSync(folder).toSorted()).toEqual(made)
  })

  test('from an older layout are brought up to date in the copy alone', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    const path = localAgentStorePath(on.dataDir)
    const old = new Database(path)
    old.exec('DROP TABLE message_addresses; DROP TABLE read_state')
    old.close()
    expect(texts((await read(archiveOf(on), '/channels/chat/messages')).body)).toHaveLength(4)
    const still = new Database(path, { readonly: true })
    expect(still.query("SELECT 1 FROM sqlite_master WHERE name = 'read_state'").get()).toBeNull()
    still.close()
  })

  test('stay closed when the copy was changed, and say so without falling back', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    settle(on)
    // SQLite finishes the file only once the last statement is collected. Later, that would count
    // as a change of the store, and a new copy would replace the one changed below.
    Bun.gc(true)
    const archive = archiveOf(on)
    await read(archive, '/channels')
    const folder = join(on.dataDir, 'local-agent', 'archive')
    const copy = join(
      folder,
      readdirSync(folder).find((name) => name.endsWith('.sqlite'))!
    )
    chmodSync(copy, 0o600)
    const changed = new Database(copy)
    changed.exec("UPDATE channels SET title = 'Changed'")
    changed.close()
    expect(await read(archive, '/channels')).toMatchObject({
      status: 503,
      body: { code: 'archive_unavailable' },
    })
  })

  test('are copied again after a restart when the copy was damaged', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    settle(on)
    await read(archiveOf(on), '/channels')
    const folder = join(on.dataDir, 'local-agent', 'archive')
    const copies = () => readdirSync(folder).filter((name) => name.endsWith('.sqlite'))
    const [made] = copies()
    // Cut off, as after a power loss, with a record that still names it.
    chmodSync(join(folder, made!), 0o600)
    truncateSync(join(folder, made!), 5_000)
    expect(texts((await read(archiveOf(on), '/channels/chat/messages')).body)).toHaveLength(4)
    expect(copies()).toHaveLength(1)
    expect(copies()).not.toEqual([made!])
  })

  test('stay readable after a restart when the store can no longer be copied', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    settle(on)
    await read(archiveOf(on), '/channels')
    writeFileSync(localAgentStorePath(on.dataDir), 'not a database any more')
    expect(texts((await read(archiveOf(on), '/channels/chat/messages')).body)).toHaveLength(4)
  })

  test('beside a damaged part of the store stay readable with no earlier copy', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    settle(on)
    const path = localAgentStorePath(on.dataDir)
    const db = new Database(path)
    const { page } = db
      .query("SELECT rootpage AS page FROM sqlite_master WHERE name = 'external_agent_deliveries'")
      .get() as { page: number }
    const { page_size: size } = db.query('PRAGMA page_size').get() as { page_size: number }
    db.close()
    const bytes = readFileSync(path)
    bytes.fill(0xff, (page - 1) * size, page * size)
    writeFileSync(path, bytes)
    const archive = archiveOf(on)
    expect((await read(archive, '/channels')).body.value).toHaveLength(2)
    expect(texts((await read(archive, '/channels/chat/messages')).body)).toHaveLength(4)
  })

  test('stay when the store is lost and an empty one, or none, is in its place', async () => {
    const on = machine()
    const { store, channel } = await converse(on)
    store.insertAgent({
      id: 'agent',
      name: 'Release helper',
      roleSummary: null,
      lifecycleState: 'active',
      revision: 1,
      createdAt: STAMP,
      updatedAt: STAMP,
      idempotencyKey: 'first',
    } as never)
    store.insertProjectChannel(
      channel('hidden', { idempotencyKey: 'messaging:bot', kind: 'project' }) as never,
      { scope, projectId: 'project', primary: false }
    )
    store.close()
    await read(archiveOf(on), '/channels')
    const old = (await read(archiveOf(on), '/channels/chat/messages')).body
    const lost = storeLost(on)
    const path = localAgentStorePath(lost.dataDir)
    const archive = archiveOf(lost)
    const listed = async (from = archiveOf(lost)) =>
      (await read(from, '/channels')).body.value.map((each: any) => each.id).toSorted()

    expect(await listed()).toEqual(['chat', 'done'])
    expect(await listed(archive)).toEqual(['chat', 'done'])
    openLocalAgentStore(path).close()
    expect(await listed()).toEqual(['chat', 'done'])
    // What is written from then on is there too, and nothing that was hidden shows.
    const later = openLocalAgentStore(path)
    later.insertChannel(channel('new', { idempotencyKey: 'messaging:bot' }) as never)
    later.insertChannel(channel('mine') as never)
    later.close()
    for (let again = 0; again < 2; again += 1) {
      expect(await listed(archive)).toEqual(['chat', 'done', 'mine'])
      expect((await read(archive, '/channels/chat/messages')).body).toEqual(old)
      const more = openLocalAgentStore(path)
      more.insertChannel(
        channel(`later-${again}`, { idempotencyKey: `messaging:${again}` }) as never
      )
      more.close()
    }
  })

  test('keep what an older store put back does not have, in order beside what came since', async () => {
    const on = machine()
    const { store, message } = await converse(on)
    settle(on)
    const backup = readFileSync(localAgentStorePath(on.dataDir))
    message('after', { idempotencyKey: 'once' })
    message('last', {})
    store.deleteMessage('note', 1, STAMP)
    store.close()
    await read(archiveOf(on), '/channels')
    const lost = storeLost(on)
    const path = localAgentStorePath(lost.dataDir)
    writeFileSync(path, backup)
    const put = openLocalAgentStore(path)
    const { id: _, ...since } = put.message('note')!
    put.appendMessage({ ...since, id: 'since', bodySealed: null, idempotencyKey: 'once' } as never)
    put.close()
    for (let again = 0; again < 2; again += 1) {
      const { messages } = (await read(archiveOf(lost), '/channels/chat/messages')).body.value
      expect(messages.map((each: any) => each.id)).toEqual([
        'ask',
        'reply',
        'restored',
        'note',
        'since',
        'after',
        'last',
      ])
    }
  })

  test('leave nothing behind of a copy that was interrupted', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    settle(on)
    const folder = join(on.dataDir, 'local-agent', 'archive')
    mkdirSync(folder, { recursive: true })
    const id = '00000000-0000-4000-8000-000000000000'
    const left = ['.sqlite', '.sqlite-wal', '.sqlite-shm', '.sqlite-journal']
    for (const end of left) writeFileSync(join(folder, `conversations-${id}${end}`), 'x')
    writeFileSync(join(folder, `archive-${id}.json`), '{}')
    await read(archiveOf(on), '/channels')
    expect(readdirSync(folder).filter((name) => name.includes(id))).toEqual([])
  })

  test('show a message that does not open without hiding the others', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    const stranger = archiveOf({ ...on, credentialStore: createInMemoryVaultKeyStore() })
    // Another device's key: nothing here was sealed for it.
    expect((await read(stranger, '/channels/chat/messages')).status).toBe(503)
    const path = localAgentStorePath(on.dataDir)
    const db = new Database(path)
    const { body_sealed } = db
      .query("SELECT body_sealed FROM messages WHERE id = 'note'")
      .get() as {
      body_sealed: string
    }
    const seal = JSON.parse(body_sealed)
    seal.ciphertext = (seal.ciphertext[0] === 'A' ? 'B' : 'A') + seal.ciphertext.slice(1)
    db.query("UPDATE messages SET body_sealed = ? WHERE id = 'note'").run(JSON.stringify(seal))
    db.close()
    expect(texts((await read(archiveOf(on), '/channels/chat/messages')).body).at(-1)).toEqual([
      'note',
      null,
    ])
  })

  test('show the others on the page of a message that is damaged in any part', async () => {
    const on = machine()
    const { store, message } = await converse(on)
    const damage: Record<string, string> = {
      cut: 'body_sealed = \'{"workspaceId":\'',
      shape: 'body_sealed = \'{"v":99}\'',
      // The seal of another message must not show its text here.
      swapped: "body_sealed = (SELECT body_sealed FROM messages WHERE id = 'note')",
      status: `body_status = '{"kind":"other"}'`,
      sender: "sender = 'nobody'",
      stranger: `sender = '{"kind":"later"}'`,
      mentions: `mentions = '[{"kind":"later"}]'`,
      list: "mentions = 'x'",
      both: "deleted = 1, body_sealed = (SELECT body_sealed FROM messages WHERE id = 'note')",
    }
    for (const id of Object.keys(damage)) message(id, {})
    store.close()
    const db = new Database(localAgentStorePath(on.dataDir))
    for (const [id, set] of Object.entries(damage))
      db.query(`UPDATE messages SET ${set} WHERE id = ?`).run(id)
    db.close()
    const archive = archiveOf(on)
    const page = await read(archive, '/channels/chat/messages')
    expect(page.status).toBe(200)
    expect(texts(page.body)).toEqual([
      ['ask', 'What is new?'],
      ['reply', 'Nothing yet.'],
      ['restored', 'From a backup.'],
      ['note', 'A note.'],
      ...Object.keys(damage).map((id) => [id, null]),
    ])
    expect((await read(archive, '/channels/chat/archive-export')).body.value.messages).toHaveLength(
      13
    )
    expect((await read(archive, '/messages/sender')).status).toBe(200)
  })

  test('hide project conversations of anyone but their owner, and close with the workspace', async () => {
    const on = machine()
    const { store, channel } = await converse(on)
    store.insertProjectChannel(channel('work', { kind: 'project', agentId: null }) as never, {
      scope,
      projectId: 'project',
      primary: false,
    })
    store.close()
    const signedOut = archiveOf(on, {
      projects: async () => {
        throw new Error('unavailable')
      },
    })
    const names = (await read(signedOut, '/channels')).body.value.map((each: any) => each.id)
    expect(names).toEqual(['chat', 'done'])
    const removing = archiveOf(on, {
      assertReadable: () => {
        throw new Error('workspace_cleanup_pending')
      },
    })
    expect((await read(removing, '/channels')).status).toBe(403)
  })

  test('open where SQLite keeps the files of its log, as on macOS', async () => {
    using macos = likeMacos()
    expect(macos).toBeDefined()
    const on = machine()
    const { store } = await converse(on)
    store.close()
    const lines: string[] = []
    const archive = archiveOf(on, { log: (line) => lines.push(line) })
    const list = await read(archive, '/channels')
    expect(lines).toEqual([])
    expect(list.body.value.map((each: any) => each.id)).toEqual(['chat', 'done'])
    expect(texts((await read(archive, '/channels/chat/messages')).body)).toHaveLength(4)
    const folder = join(on.dataDir, 'local-agent', 'archive')
    expect(readdirSync(folder).filter((name) => /-(?:wal|shm)$/.test(name))).toEqual([])
  })

  test('that were never had are an empty list, also as on macOS', async () => {
    using macos = likeMacos()
    expect(macos).toBeDefined()
    const on = machine()
    openLocalAgentStore(localAgentStorePath(on.dataDir)).close()
    const lines: string[] = []
    const list = await read(archiveOf(on, { log: (line) => lines.push(line) }), '/channels')
    expect([list.status, list.body.value, lines]).toEqual([200, [], []])
  })

  test('are absent while their store is only being created', async () => {
    const on = machine()
    const path = localAgentStorePath(on.dataDir)
    mkdirSync(dirname(path))
    const creating = new Database(path)
    creating.exec('BEGIN EXCLUSIVE')
    const lines: string[] = []
    const list = await read(archiveOf(on, { log: (line) => lines.push(line) }), '/channels')
    creating.close()
    expect([list.status, lines]).toEqual([404, []])
  })

  test('of a new machine are simply absent, and nothing is made for them', async () => {
    const on = machine()
    expect((await read(archiveOf(on), '/channels')).status).toBe(404)
    expect(existsSync(join(on.dataDir, 'local-agent'))).toBe(false)
  })

  test('are reached through the explicit archive address of the local agent', async () => {
    const on = machine()
    const { store } = await converse(on)
    store.close()
    const local = createDeviceLocalAgent({
      ...on,
      host: () => undefined,
      legacyArchive: archiveOf(on),
    })
    const answer = await local.request({
      method: 'GET',
      path: `${base}/legacy-archive/channels/chat/messages?limit=1`,
    })
    expect(answer).toMatchObject({ status: 200, body: { source: 'legacy_archive' } })
  })
})
