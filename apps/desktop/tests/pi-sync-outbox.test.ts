import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  generateRelaySigningKeyPair,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { newSyncItemId } from '@adea-ai/runtime-gateway-protocol/device-sync'

import { createPiSyncEngine } from '../shell/src/pi-device/sync/engine'
import { SYNC_FOLDER_MARK } from '../shell/src/pi-device/sync/folder'
import { openPiSyncOutbox, piSyncOutboxPath } from '../shell/src/pi-device/sync/outbox'
import {
  syncWorld,
  workspaceId,
} from '../../../packages/api-client/tests/unit/support/device-sync-server'

async function desktops() {
  const w = await syncWorld()
  const directory = mkdtempSync(join(tmpdir(), 'pi-sync-outbox-'))
  /** A desktop as the app runs it: its folder, state file and SQLite queue; `restart` reopens all. */
  const desktop = (name: string, key: RelaySigningKeyPair) => {
    const root = join(directory, name, 'Synced')
    const dataDir = join(directory, name, 'data')
    const logs: string[] = []
    const start = () => {
      const outbox = openPiSyncOutbox(piSyncOutboxPath(dataDir, workspaceId))
      const engine = createPiSyncEngine({
        root,
        statePath: join(dataDir, 'state.json'),
        keyId: key.keyId,
        now: w.now,
        watch: false,
        reconcile: false,
        log: (code) => logs.push(code),
        client: () => w.client(key, outbox),
      })
      return { engine, outbox }
    }
    let running = start()
    return {
      logs,
      dataDir,
      sync: () => running.engine.syncOnce(),
      status: () => running.engine.status(),
      queued: () => running.outbox.list(),
      restart(between?: () => void) {
        running.engine.stop()
        running.outbox.close()
        between?.()
        running = start()
      },
      write(path: string, text: string) {
        mkdirSync(join(root, path, '..'), { recursive: true })
        writeFileSync(join(root, path), text)
      },
      list: () =>
        readdirSync(root)
          .filter((entry) => entry !== SYNC_FOLDER_MARK)
          .toSorted(),
      read: (path: string) => readFileSync(join(root, path), 'utf8'),
    }
  }
  return {
    w,
    primary: desktop('primary', w.keys.primary),
    laptop: desktop('laptop', w.keys.laptop),
  }
}

const puts = (log: readonly { objectIds: string[] }[]) =>
  log.filter((entry) => entry.objectIds.length > 0).length

describe('desktop sync queue', () => {
  test('a new file whose append answer was lost lands once after a restart, with no conflict copy', async () => {
    const { w, primary, laptop } = await desktops()
    laptop.write('report-canary-5d0b.txt', 'quarterly-canary-5d0b')
    // The answer is lost, and the round's own retry finds the network gone too.
    w.server.fault({ action: 'append', mode: 'lose' })
    w.server.fault({ action: 'append', mode: 'drop' })
    expect((await laptop.sync()).status).toBe('failed')
    expect(w.server.log).toHaveLength(1)

    laptop.restart()
    expect(await laptop.sync()).toEqual({ status: 'synced' })
    expect(puts(w.server.log)).toBe(1)
    expect(laptop.list()).toEqual(['report-canary-5d0b.txt'])

    expect(await primary.sync()).toEqual({ status: 'synced' })
    expect(primary.list()).toEqual(['report-canary-5d0b.txt'])
    expect(primary.read('report-canary-5d0b.txt')).toBe('quarterly-canary-5d0b')
    // A later round on either side writes nothing more.
    await laptop.sync()
    await primary.sync()
    expect(puts(w.server.log)).toBe(1)
  })

  test('a damaged queue is kept beside a new one, and its unsent file still goes out', async () => {
    const { w, primary, laptop } = await desktops()
    laptop.write('a.txt', 'a')
    w.server.fault({ action: 'commits', mode: 'drop' })
    w.server.fault({ action: 'commits', mode: 'drop' })
    expect((await laptop.sync()).status).toBe('failed')
    const path = piSyncOutboxPath(laptop.dataDir, workspaceId)
    laptop.restart(() => writeFileSync(path, 'not a database, but long enough to be read as one'))
    expect(await laptop.sync()).toEqual({ status: 'synced' })
    expect(puts(w.server.log)).toBe(1)
    await primary.sync()
    expect(primary.read('a.txt')).toBe('a')
    expect(readdirSync(join(path, '..')).some((name) => name.includes('.corrupt-'))).toBe(true)
  })

  test('an edit whose answer was lost does not become two concurrent versions', async () => {
    const { w, primary, laptop } = await desktops()
    laptop.write('plan.md', 'v1')
    await laptop.sync()
    await primary.sync()
    laptop.write('plan.md', 'v2 from the laptop')
    // The answer is lost, and the round's own retry finds the network gone too.
    w.server.fault({ action: 'append', mode: 'lose' })
    w.server.fault({ action: 'append', mode: 'drop' })
    expect((await laptop.sync()).status).toBe('failed')
    laptop.restart()
    await laptop.sync()
    await primary.sync()
    expect(primary.list()).toEqual(['plan.md'])
    expect(primary.read('plan.md')).toBe('v2 from the laptop')
    expect(laptop.list()).toEqual(['plan.md'])
  })

  test('offline, a round stops at the queue and writes nothing on top of it', async () => {
    const { w, laptop } = await desktops()
    laptop.write('a.txt', 'a')
    w.server.fault({ action: 'commits', mode: 'drop' })
    w.server.fault({ action: 'commits', mode: 'drop' })
    expect((await laptop.sync()).status).toBe('failed')
    w.server.setOffline(true)
    laptop.write('b.txt', 'b')
    expect(await laptop.sync()).toEqual({ status: 'failed', code: 'SYNC_OFFLINE' })
    w.server.setOffline(false)
    expect(await laptop.sync()).toEqual({ status: 'synced' })
    expect(puts(w.server.log)).toBe(2)
  })

  test('the queue file is owner-only and holds no name, path or content', async () => {
    const { w, laptop } = await desktops()
    laptop.write('secret-canary-qx7k/notes-canary-qx7k.txt', 'body-canary-qx7k')
    w.server.fault({ action: 'commits', mode: 'drop' })
    w.server.fault({ action: 'commits', mode: 'drop' })
    expect((await laptop.sync()).status).toBe('failed')
    const path = piSyncOutboxPath(laptop.dataDir, workspaceId)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const db = new Database(path, { readonly: true })
    const rows = db
      .query<{ record: string; blob: Uint8Array | null }, []>('SELECT record, blob FROM outbox')
      .all()
    db.close()
    expect(rows.length).toBeGreaterThan(0)
    const kept = rows
      .map((row) => row.record + Buffer.from(row.blob ?? []).toString('latin1'))
      .join('\n')
    expect(kept).not.toContain('canary')
    expect(kept).not.toContain('qx7k')
  })

  test('a refused write stays queued and counted until the same file lands, never dropped', async () => {
    const { w, laptop } = await desktops()
    laptop.write('big.txt', 'big')
    for (let round = 0; round < 2; round += 1) {
      w.server.fault({
        action: 'append',
        mode: 'status',
        code: 'SYNC_ENTRY_TOO_LARGE',
        status: 413,
      })
      await laptop.sync()
      expect(laptop.logs).toContain('SYNC_ENTRY_TOO_LARGE')
      // Tried again each round, it stays one item and one listed refusal.
      expect(await laptop.queued()).toHaveLength(1)
      expect(laptop.status().refused).toBe(1)
    }
    expect(await laptop.sync()).toEqual({ status: 'synced' })
    expect(await laptop.queued()).toEqual([])
    expect(laptop.status().refused).toBeUndefined()
    expect(puts(w.server.log)).toBe(1)
  })

  test('when its keys cannot be read, a round holds the queue and sends nothing', async () => {
    const { w, laptop } = await desktops()
    laptop.write('a.txt', 'a')
    w.server.fault({ action: 'commits', mode: 'drop' })
    w.server.fault({ action: 'commits', mode: 'drop' })
    expect((await laptop.sync()).status).toBe('failed')
    w.hold(w.keys.laptop, new Error('SYNC_CONTENT_KEYS_UNAVAILABLE'))
    expect(await laptop.sync()).toEqual({ status: 'waiting_for_key', code: 'SYNC_HOLD_FOR_KEYS' })
    expect(laptop.status().state).toBe('waiting_for_key')
    expect(w.server.log).toHaveLength(0)
    expect(await laptop.queued()).toHaveLength(1)
    w.hold(w.keys.laptop, [w.ck1])
    expect(await laptop.sync()).toEqual({ status: 'synced' })
    expect(puts(w.server.log)).toBe(1)
  })

  test('the SQLite queue keeps a replay across a restart and lands it in one step', async () => {
    const w = await syncWorld()
    const path = join(mkdtempSync(join(tmpdir(), 'pi-sync-land-')), 'q.outbox.sqlite')
    let outbox = openPiSyncOutbox(path)
    const old = await w
      .client(w.keys.laptop, outbox)
      .queuePut('files', newSyncItemId(), new TextEncoder().encode('replay-body'), {
        path: 'replay.txt',
      })
    await w.revoke(w.keys.laptop)
    await w.client(w.keys.laptop, outbox).flush()
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    const [replayed] = await w.client(fresh, outbox).replayRevoked()
    outbox.close()
    outbox = openPiSyncOutbox(path)
    const again = w.client(fresh, outbox)
    expect(await again.replayRevoked()).toEqual([])
    expect((await again.flush()).delivered.map((write) => write.entryId)).toEqual([
      replayed!.replayedAs,
    ])
    expect(await outbox.list()).toMatchObject([
      { entryId: old.entryId, landedAs: replayed!.replayedAs, landedSeq: 1 },
    ])
    outbox.close()
  })

  test('the SQLite queue dismisses a refused replay and its original across restart', async () => {
    const w = await syncWorld()
    const path = join(mkdtempSync(join(tmpdir(), 'pi-sync-discard-')), 'q.outbox.sqlite')
    let outbox = openPiSyncOutbox(path)
    await w.client(w.keys.laptop, outbox).queuePut('files', newSyncItemId(), new Uint8Array([1]), {
      path: 'dismissed.txt',
    })
    await w.revoke(w.keys.laptop)
    await w.client(w.keys.laptop, outbox).flush()
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    const again = w.client(fresh, outbox)
    const [replayed] = await again.replayRevoked()
    w.server.fault({ action: 'append', mode: 'status', code: 'SYNC_ENTRY_TOO_LARGE', status: 413 })
    await again.flush()
    await again.discard(replayed!.replayedAs)
    outbox.close()
    outbox = openPiSyncOutbox(path)
    expect(await outbox.list()).toEqual([])
    expect(await w.client(fresh, outbox).replayRevoked()).toEqual([])
    expect(w.server.log).toHaveLength(0)
    outbox.close()
  })

  test('a failed SQLite dismissal rolls back the replay and original together', async () => {
    const w = await syncWorld()
    const path = join(mkdtempSync(join(tmpdir(), 'pi-sync-discard-rollback-')), 'q.outbox.sqlite')
    const outbox = openPiSyncOutbox(path)
    const old = await w
      .client(w.keys.laptop, outbox)
      .queuePut('files', newSyncItemId(), new Uint8Array([1]), { path: 'kept.txt' })
    await w.revoke(w.keys.laptop)
    await w.client(w.keys.laptop, outbox).flush()
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    const again = w.client(fresh, outbox)
    const [replayed] = await again.replayRevoked()
    w.server.fault({ action: 'append', mode: 'status', code: 'SYNC_ENTRY_TOO_LARGE', status: 413 })
    await again.flush()
    const db = new Database(path)
    db.run(`CREATE TRIGGER refuse_original_delete BEFORE DELETE ON outbox
      WHEN OLD.position = 1 BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END`)
    try {
      await expect(again.discard(replayed!.replayedAs)).rejects.toThrow('injected delete failure')
      expect((await outbox.list()).map((write) => write.entryId)).toEqual([
        old.entryId,
        replayed!.replayedAs,
      ])
      expect(await w.client(fresh, outbox).replayRevoked()).toEqual([])
    } finally {
      db.close()
      outbox.close()
    }
  })

  test('the desktop still counts a refusal when replay creation cannot open its old key', async () => {
    const w = await syncWorld()
    const directory = mkdtempSync(join(tmpdir(), 'pi-sync-failed-replay-'))
    const outbox = openPiSyncOutbox(join(directory, 'q.outbox.sqlite'))
    await w.client(w.keys.laptop, outbox).queuePut('files', newSyncItemId(), new Uint8Array([1]), {
      path: 'kept.txt',
    })
    await w.revoke(w.keys.laptop)
    await w.client(w.keys.laptop, outbox).flush()
    const fresh = await generateRelaySigningKeyPair('device')
    await w.approve(fresh)
    w.hold(fresh, [w.ck2])
    const engine = createPiSyncEngine({
      root: join(directory, 'Synced'),
      statePath: join(directory, 'state.json'),
      keyId: fresh.keyId,
      now: w.now,
      watch: false,
      reconcile: false,
      client: () => w.client(fresh, outbox),
    })
    try {
      expect(await engine.syncOnce()).toEqual({ status: 'failed', code: 'SYNC_KEY_UNAVAILABLE' })
      expect(engine.status().refused).toBe(1)
      expect(await outbox.list()).toHaveLength(1)
      expect(w.server.log).toHaveLength(0)
    } finally {
      engine.stop()
      outbox.close()
    }
  })
})
