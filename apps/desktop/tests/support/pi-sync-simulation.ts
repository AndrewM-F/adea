// Two or three simulated machines, each a real sync engine with its own folder, state file and
// SQLite queue, against one in-memory Adea that drops requests, loses answers, answers late, sends
// garbage and fails. Machines are killed at a request and started again, people keep editing while
// a round runs, and every choice comes from one seed.
//
// The rules it checks once every machine could sync again: content no person replaced or deleted is
// on every machine, content every reader of it moved past is on none, and with one person writing,
// every folder is exactly the writer's.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { generateContentKey, importContentKey } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  DeviceSyncError,
  SYNC_REQUEST_HEADER,
  verifySyncRequest,
} from '@adea-ai/runtime-gateway-protocol/device-sync'
import { createDeviceSync } from '@adea-ai/api-client/device-sync'

import { createPiSyncCheckpointer } from '../../shell/src/pi-device/sync/checkpoint'
import { createPiSyncEngine } from '../../shell/src/pi-device/sync/engine'
import { openPiSyncOutbox, type PiSyncOutbox } from '../../shell/src/pi-device/sync/outbox'
import { createPiSyncRewrapper } from '../../shell/src/pi-device/sync/rewrap'

const ADEA_WORKSPACE = '6f1c2a3e-1b2c-4d5e-8f90-0a1b2c3d4e5f'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const ROUTE = `/api/v1/workspaces/${ADEA_WORKSPACE}/sync/`

export type SimulationOptions = Readonly<{
  seed: number
  machines?: number
  /** Machines whose person changes files; the others only read. All by default. */
  writers?: number
  steps?: number
  /** Chance that a request meets a fault. */
  faults?: number
  /** Chance that a request is where its machine dies. */
  kills?: number
  /** Chance that a person changes a file while a request is out. */
  editsDuringRequests?: number
  /** How far each machine's clock is off, in ms. */
  skews?: readonly number[]
  /** The first machine writes checkpoints, and Adea prunes the log behind them. */
  compaction?: boolean
  /** The files people make and change. */
  names?: readonly string[]
  /** Answers each step taken, for reading a failure. */
  trace?: (line: string) => void
}>

export type SimulationResult = Readonly<{
  problems: readonly string[]
  /** Each machine's files at the end, by path. */
  folders: readonly Readonly<Record<string, string>>[]
}>

type Row = Record<string, unknown> & {
  seq: number
  entryId: string
  ciphertext: string
  authorKeyId: string
  objectIds: string[]
}
type StoredObject = {
  size: number
  checksum: string
  state: 'pending' | 'committed' | 'released'
  bytes?: Uint8Array<ArrayBuffer>
}

/** A small seeded generator (mulberry32). */
function random(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    chance: (p: number) => next() < p,
    below: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!,
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

/** Adea's sync route, Control Plane and object store, with the Control Plane's own rules. */
function createServer(keyring: () => AuthorizedSenderKeyring, now: () => Date) {
  const objects = new Map<string, StoredObject>()
  const log: Row[] = []
  const checkpoints: (Row & Record<string, unknown>)[] = []
  let floor = 0

  async function handle(url: URL, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers)
    if (url.hostname === 'r2.example') {
      const object = objects.get(url.pathname.split('/').at(-1) ?? '')
      if (!object || object.state === 'released') return new Response(null, { status: 404 })
      if (init.method !== 'PUT')
        return object.bytes ? new Response(object.bytes) : new Response(null, { status: 404 })
      const bytes = new Uint8Array(init.body as Uint8Array)
      if (bytes.byteLength !== object.size) return new Response(null, { status: 403 })
      object.bytes = bytes
      return new Response(null, { status: 200 })
    }
    const body = new Uint8Array(init.body as Uint8Array)
    let author: { senderKeyId: string }
    try {
      author = await verifySyncRequest({
        header: headers.get(SYNC_REQUEST_HEADER),
        method: 'POST',
        path: url.pathname,
        body,
        keyring: keyring(),
        workspaceId: CP_WORKSPACE,
        now: now(),
      })
    } catch (error) {
      return json({ code: error instanceof DeviceSyncError ? error.code : 'SYNC_UNAVAILABLE' }, 401)
    }
    const request = JSON.parse(new TextDecoder().decode(body))
    const expiresAt = new Date(now().getTime() + 600_000).toISOString()
    const urlOf = (id: string) => `https://r2.example/${id}`
    switch (url.pathname.slice(ROUTE.length)) {
      case 'uploads': {
        const { objectId, size, ciphertextSha256 } = request
        const checksum = Buffer.from(ciphertextSha256.slice(7), 'hex').toString('base64')
        const known = objects.get(objectId)
        if (known && (known.state !== 'pending' || known.checksum !== checksum))
          return json({ code: 'SYNC_OBJECT_CONFLICT' }, 409)
        if (!known) objects.set(objectId, { size, checksum, state: 'pending' })
        return json({
          objectId,
          url: urlOf(objectId),
          headers: { 'content-length': String(size), 'x-amz-checksum-sha256': checksum },
          expiresAt,
        })
      }
      case 'commits': {
        const object = objects.get(request.objectId)
        if (!object?.bytes || object.state === 'released')
          return json({ code: 'SYNC_OBJECT_NOT_COMMITTED' }, 409)
        object.state = 'committed'
        return json({ objectId: request.objectId, size: object.size })
      }
      case 'downloads': {
        const ids = request.objectIds as string[]
        const found = ids.filter((id) => objects.get(id)?.state === 'committed')
        return json({
          downloads: found.map((objectId) => ({
            objectId,
            url: urlOf(objectId),
            size: objects.get(objectId)!.size,
          })),
          missing: ids.filter((id) => !found.includes(id)),
          expiresAt,
        })
      }
      case 'releases':
        for (const id of request.objectIds as string[]) {
          const object = objects.get(id)
          if (object) object.state = 'released'
        }
        return json({ released: request.objectIds.length })
      case 'append': {
        const entries = request.entries as Row[]
        if (entries.some((entry) => entry.authorKeyId !== author.senderKeyId))
          return json({ code: 'SYNC_AUTHOR_MISMATCH' }, 403)
        for (const entry of entries) {
          const known = log.find((row) => row.entryId === entry.entryId)
          if (known && known.ciphertext !== entry.ciphertext)
            return json({ code: 'SYNC_ENTRY_CONFLICT' }, 409)
          if (!known && entry.objectIds.some((id) => objects.get(id)?.state !== 'committed'))
            return json({ code: 'SYNC_OBJECT_NOT_COMMITTED' }, 409)
        }
        return json({
          entries: entries.map((entry) => {
            let row = log.find((candidate) => candidate.entryId === entry.entryId)
            if (!row) {
              row = { ...entry, seq: log.length + 1, createdAt: now().toISOString() }
              log.push(row)
            }
            return { entryId: row.entryId, seq: row.seq }
          }),
        })
      }
      case 'log': {
        const { afterSeq, limit = 500 } = request
        if (afterSeq < floor) return json({ code: 'SYNC_LOG_COMPACTED' }, 409)
        return json({
          entries: log.filter((row) => row.seq > afterSeq).slice(0, limit),
          headSeq: log.length,
        })
      }
      case 'checkpoint':
        return json({
          checkpoint: checkpoints.at(-1) ?? null,
          previous: checkpoints.at(-2) ?? null,
          floorSeq: floor,
          headSeq: log.length,
        })
      case 'register': {
        const { entryId, throughSeq, prevEntryId, partObjectIds = [] } = request
        const row = log.find((entry) => entry.entryId === entryId)
        if (!row || throughSeq >= row.seq) return json({ code: 'SYNC_CHECKPOINT_INVALID' }, 409)
        const latest = checkpoints.at(-1)
        const answer = { entryId, seq: row.seq, throughSeq, prevEntryId }
        if (latest?.entryId === entryId) return json(answer)
        if ((latest?.entryId ?? null) !== prevEntryId)
          return json({ code: 'SYNC_CHECKPOINT_CONFLICT' }, 409)
        checkpoints.push({
          ...row,
          throughSeq,
          prevEntryId,
          partObjectIds,
          registeredAt: now().toISOString(),
        })
        return json(answer)
      }
      case 'ack':
        return json({ appliedSeq: request.appliedSeq })
      default:
        return json({ code: 'NOT_FOUND' }, 404)
    }
  }
  return {
    handle,
    log,
    /** Forgets the log the latest checkpoint covers, as Adea's prune job would. */
    prune() {
      floor = Math.max(floor, Number(checkpoints.at(-1)?.throughSeq ?? 0))
    },
  }
}

const isCopy = (path: string) => path.includes(' (conflict ')

export async function simulatePiSync(options: SimulationOptions): Promise<SimulationResult> {
  const rng = random(options.seed)
  const count = options.machines ?? 2
  const writers = options.writers ?? count
  const trace = options.trace ?? (() => undefined)
  const keys = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      relaySigningKeyPairFromSeed('device', Buffer.alloc(32, index + 1).toString('base64url'))
    )
  )
  const approvedAt = '2026-10-31T00:00:00.000Z'
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId: CP_WORKSPACE,
      revision: 1,
      issuedAt: approvedAt,
      primaryDeviceId: 'device-0',
      primarySigningKeyId: keys[0]!.keyId,
      entries: keys.map((key, index) => ({
        senderKeyId: key.keyId,
        kind: 'device' as const,
        principalId: 'user:user-1',
        deviceId: `device-${index}`,
        signingPublicKey: key.publicKey,
        approvedAt,
      })),
    },
    keys[0]!
  )
  const contentKey = await importContentKey(1, (await generateContentKey(1)).raw)
  let clock = Date.parse('2026-10-31T00:10:00.000Z')
  const serverNow = () => new Date((clock += 7))
  const server = createServer(() => keyring, serverNow)
  const directory = mkdtempSync(join(tmpdir(), 'pi-sync-simulation-'))

  let calm = false
  let written = 0
  // What a person saw and then replaced or deleted, and everything ever written.
  const moved = new Set<string>()
  const contents = new Set<string>()

  function machine(index: number) {
    const key = keys[index]!
    const home = join(directory, `m${index}`)
    const root = join(home, 'Synced')
    const now = () => new Date(serverNow().getTime() + (options.skews?.[index] ?? 0))
    let life = 0
    let outbox: PiSyncOutbox | undefined
    let engine: ReturnType<typeof createPiSyncEngine> | undefined
    let died: (() => void) | undefined

    function files(): Record<string, string> {
      const out: Record<string, string> = {}
      const walk = (at: string, prefix: string) => {
        for (const entry of readdirSync(at, { withFileTypes: true })) {
          if (entry.name.startsWith('.adea-sync-')) continue
          const path = prefix ? `${prefix}/${entry.name}` : entry.name
          if (entry.isDirectory()) walk(join(at, entry.name), path)
          else out[path] = readFileSync(join(at, entry.name), 'utf8')
        }
      }
      if (existsSync(root)) walk(root, '')
      return out
    }

    /** One change a person makes to a file they can see (never to a conflict copy). */
    function edit() {
      const seen = files()
      const own = Object.keys(seen).filter((path) => !isCopy(path))
      const names = options.names ?? ['a.txt', 'b.md', 'dir/c.txt', 'dir/deep/d', 'e.json']
      const path = own.length > 0 && rng.chance(0.6) ? rng.pick(own) : rng.pick(names)
      const before = seen[path]
      if (before !== undefined) moved.add(before)
      if (before !== undefined && rng.chance(0.3)) {
        trace(`m${index} deletes ${path} (${before})`)
        rmSync(join(root, path))
        return
      }
      const text = `m${index}-${(written += 1)}`
      contents.add(text)
      trace(`m${index} writes ${path}: ${before ?? '(new)'} -> ${text}`)
      mkdirSync(dirname(join(root, path)), { recursive: true })
      if (rng.chance(0.5)) writeFileSync(join(root, path), text)
      else {
        // How most editors save: a new file renamed over the old one.
        writeFileSync(join(root, `${path}.tmp`), text)
        renameSync(join(root, `${path}.tmp`), join(root, path))
      }
    }

    function start() {
      const born = (life += 1)
      const never = new Promise<never>(() => undefined)
      const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input), 'https://octy.ink')
        const action =
          url.hostname === 'r2.example' ? `r2:${init.method}` : url.pathname.split('/').at(-1)
        if (born !== life) return never
        const kill = (when: string) => {
          trace(`m${index} ${action}: killed ${when}`)
          life += 1
          died?.()
          return never
        }
        if (!calm) {
          for (let turns = rng.below(4); turns > 0; turns -= 1)
            await new Promise<void>((resolve) => setImmediate(resolve))
          if (born !== life) return never
          if (index < writers && rng.chance(options.editsDuringRequests ?? 0)) edit()
          if (rng.chance((options.kills ?? 0) / 2)) return kill('before the request')
          if (rng.chance(options.faults ?? 0)) {
            const fault = rng.pick(['drop', 'lose', 'twice', '500', '429', 'html', 'cut'])
            trace(`m${index} ${action}: ${fault}`)
            if (fault === 'drop') throw new TypeError('fetch failed')
            if (fault === '500') return json({ code: 'SYNC_UNAVAILABLE' }, 500)
            if (fault === '429')
              return new Response('{"code":"RATE_LIMITED"}', {
                status: 429,
                headers: { 'retry-after': '1' },
              })
            if (fault === 'html') return new Response('<html>Bad gateway</html>', { status: 200 })
            const answer = await server.handle(url, init)
            if (fault === 'lose') throw new TypeError('network connection lost')
            if (fault === 'cut')
              return new Response((await answer.arrayBuffer()).slice(0, 5), {
                status: answer.status,
              })
          }
        }
        const answer = await server.handle(url, init)
        if (!calm && rng.chance((options.kills ?? 0) / 2)) return kill('before the answer')
        return born === life ? answer : never
      }
      mkdirSync(home, { recursive: true })
      const queue = openPiSyncOutbox(join(home, 'outbox.sqlite'))
      outbox = queue
      const log = (code: string) => trace(`m${index} logs ${code}`)
      let client: ReturnType<typeof createDeviceSync> | undefined
      // A week passes between the writer's looks, so a checkpoint is due whenever the log moved.
      let weeks = life * 1_000
      const checkpointer =
        options.compaction && index === 0
          ? createPiSyncCheckpointer({
              statePath: join(home, 'checkpoint.json'),
              controlPlaneWorkspaceId: CP_WORKSPACE,
              keyId: key.keyId,
              enabled: () => true,
              readersCurrent: async () => true,
              now: () => new Date(clock + (weeks += 1) * 8 * 86_400_000),
              log,
            })
          : undefined
      engine = createPiSyncEngine({
        root,
        // Spelled anew for each life: a new process never waits for a round its dead one left open.
        statePath: `${home}/${'./'.repeat(born)}state.json`,
        keyId: key.keyId,
        now,
        watch: false,
        reconcile: false,
        log,
        client: (hlc) =>
          (client = createDeviceSync({
            fetch: fetch as typeof globalThis.fetch,
            workspaceId: ADEA_WORKSPACE,
            controlPlaneWorkspaceId: CP_WORKSPACE,
            signingKey: () => key,
            keyring: () => keyring,
            contentKeys: async () => [contentKey],
            now,
            outbox: queue,
            ...(hlc ? { hlc } : {}),
          })),
        rewrapper: createPiSyncRewrapper({ statePath: join(home, 'heads.json'), log }),
        ...(checkpointer
          ? {
              checkpointer: {
                observe: checkpointer.observe,
                write: () => checkpointer.write(client!),
              },
            }
          : {}),
      })
    }

    function restart() {
      trace(`m${index} restarts`)
      life += 1
      outbox?.close()
      outbox = undefined
      engine = undefined
    }

    return {
      index,
      edit,
      files,
      restart,
      /** One round; a machine that dies in it is started again. */
      async round() {
        if (!engine) start()
        const dead = new Promise<'dead'>((resolve) => {
          died = () => resolve('dead')
        })
        const result = await Promise.race([engine!.syncOnce(), dead])
        if (result !== 'dead') {
          trace(
            `m${index} round: ${result.status}${result.code ? ` ${result.code}` : ''} ${JSON.stringify(files())}`
          )
          return
        }
        // What the dead process had already handed to the disk finishes, and nothing more.
        await Bun.sleep(3)
        restart()
      },
      queued: async () => (await outbox?.list()) ?? [],
      close: () => outbox?.close(),
    }
  }

  const machines = Array.from({ length: count }, (_, index) => machine(index))
  try {
    for (let step = 0; step < (options.steps ?? 40); step += 1) {
      const roll = rng.next()
      const chosen = rng.pick(machines)
      if (roll < 0.45) {
        if (chosen.index < writers) chosen.edit()
      } else if (roll < 0.8) await chosen.round()
      else if (roll < 0.92) await Promise.all(machines.map((each) => each.round()))
      else if (roll < 0.97) chosen.restart()
      else if (options.compaction) {
        trace('prune')
        server.prune()
      }
    }
    calm = true
    trace('calm')
    // Every machine syncs until two passes over all of them write nothing more.
    for (let quiet = 0, pass = 0; quiet < 2 && pass < 20; pass += 1) {
      const before = server.log.length
      for (const each of machines) await each.round()
      quiet = server.log.length === before ? quiet + 1 : 0
    }
    const folders = machines.map((each) => each.files())
    const problems: string[] = []
    folders.forEach((folder, index) => {
      const held = new Set(Object.values(folder))
      for (const text of contents)
        if (!moved.has(text) && !held.has(text)) problems.push(`m${index} lost ${text}`)
      for (const [path, text] of Object.entries(folder)) {
        if (!contents.has(text)) problems.push(`m${index} ${path} holds bytes nobody wrote`)
        if (moved.has(text)) problems.push(`m${index} ${path} brought back ${text}`)
        if (writers === 1 && isCopy(path)) problems.push(`m${index} ${path} is a conflict of one`)
      }
    })
    for (const each of machines) {
      const queued = await each.queued()
      if (queued.length > 0) problems.push(`m${each.index} still queues ${queued.length}`)
    }
    return { problems, folders }
  } finally {
    for (const each of machines) each.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
