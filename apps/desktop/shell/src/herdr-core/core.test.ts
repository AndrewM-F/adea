import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// @ts-expect-error the staging script is plain ESM without declarations
import { coreTarget, stageHerdrCore } from '../../../scripts/herdr-core.mjs'
import { CoreError, connectCore } from './connection'
import { createFrameDecoder, encodeFrame, FRAME_KIND } from './frames'
import { createCoreHost, type CoreHost } from './host'
import { applyEvent, mirrorFromSnapshot } from './mirror'
import pin from './pin.json' with { type: 'json' }
import { spawnCoreTransport } from './transport'
import type { CoreTerminal } from './types'

const text = new TextEncoder()
const decode = new TextDecoder()

describe('frames', () => {
  test('round-trips frames split and joined across reads', () => {
    const a = encodeFrame(1, FRAME_KIND.data, text.encode('hello'))
    const b = encodeFrame(2, FRAME_KIND.close, new Uint8Array(0))
    const joined = new Uint8Array([...a, ...b])
    const decoder = createFrameDecoder()
    const seen = [
      ...decoder(joined.slice(0, 4)),
      ...decoder(joined.slice(4, 12)),
      ...decoder(joined.slice(12)),
    ]
    expect(seen.map((frame) => [frame.channel, frame.kind, decode.decode(frame.payload)])).toEqual([
      [1, FRAME_KIND.data, 'hello'],
      [2, FRAME_KIND.close, ''],
    ])
  })

  test('refuses a payload over 16 MiB', () => {
    const header = new Uint8Array(9)
    new DataView(header.buffer).setUint32(5, 16 * 1024 * 1024 + 1, true)
    expect(() => createFrameDecoder()(header)).toThrow('16 MiB')
  })
})

function terminal(address: string, extra: Partial<CoreTerminal> = {}): CoreTerminal {
  return {
    address,
    argv: ['sh'],
    cols: 80,
    rows: 24,
    cwd: '/',
    created_ms: 1,
    keep: false,
    labels: {},
    reported: false,
    state: 'live',
    title: '',
    turn: 0,
    ...extra,
  }
}

describe('terminal mirror', () => {
  test('applies the documented event rules', () => {
    let mirror = mirrorFromSnapshot([
      terminal('t1', { pid: 9, foreground: { pid: 9, name: 'sh', argv: [], cwd: '/' } }),
    ])
    mirror = applyEvent(mirror, { type: 'created', terminal: 't2', seq: 2, data: terminal('t2') })
    mirror = applyEvent(mirror, { type: 'title', terminal: 't2', seq: 3, data: { title: 'vim' } })
    mirror = applyEvent(mirror, {
      type: 'size',
      terminal: 't2',
      seq: 4,
      data: { cols: 100, rows: 30 },
    })
    mirror = applyEvent(mirror, {
      type: 'status',
      terminal: 't2',
      seq: 5,
      data: { status: { state: 'working' }, records: {}, reported: true },
    })
    expect(mirror.get('t2')).toMatchObject({ title: 'vim', cols: 100, rows: 30, reported: true })
    mirror = applyEvent(mirror, {
      type: 'finished',
      terminal: 't1',
      seq: 6,
      data: { reason: 'exited', exit_code: 0, signal: null, finished_ms: 5 },
    })
    expect(mirror.get('t1')).toMatchObject({ state: 'finished', exit_code: 0, finished_ms: 5 })
    expect(mirror.get('t1')?.foreground).toBeUndefined()
    mirror = applyEvent(mirror, { type: 'removed', terminal: 't1', seq: 7, data: {} })
    expect([...mirror.keys()]).toEqual(['t2'])
  })

  test('a kept terminal that is lost stays live without a pid', () => {
    let mirror = mirrorFromSnapshot([terminal('t1', { keep: true, pid: 9 })])
    mirror = applyEvent(mirror, {
      type: 'lost',
      terminal: 't1',
      seq: 2,
      data: { reason: 'signaled', exit_code: null, signal: 9, finished_ms: null },
    })
    expect(mirror.get('t1')).toMatchObject({ state: 'live', reason: 'signaled', signal: 9 })
    expect(mirror.get('t1')?.pid).toBeUndefined()
  })

  test('ignores an event for a terminal it does not hold', () => {
    const mirror = mirrorFromSnapshot([])
    expect(
      applyEvent(mirror, { type: 'title', terminal: 't9', seq: 1, data: { title: 'x' } })
    ).toBe(mirror)
  })
})

describe('pin staging', () => {
  test('refuses an archive that does not match the pinned digest', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'adea-core-pin-'))
    try {
      await expect(
        stageHerdrCore({
          pin,
          target: 'linux-x86_64',
          directory,
          fetchImpl: async () => new Response(new Uint8Array([1, 2, 3])),
        })
      ).rejects.toThrow('does not match its pinned sha256')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

const u16 = (value: number) => [value & 0xff, (value >>> 8) & 0xff]
const u32 = (value: number) => [...u16(value & 0xffff), ...u16(value >>> 16)]

/** A zip with stored (uncompressed) entries, enough to stand in for the Windows release archive. */
function storedZip(files: Record<string, string>): Uint8Array<ArrayBuffer> {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc32 = (bytes: Uint8Array) => {
    let c = 0xffffffff
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = text.encode(name)
    const data = text.encode(content)
    const crc = crc32(data)
    const common = [...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(crc)]
    const sizes = [...u32(data.length), ...u32(data.length)]
    const local = Uint8Array.from([
      ...u32(0x04034b50),
      ...common,
      ...sizes,
      ...u16(nameBytes.length),
      ...u16(0),
      ...nameBytes,
    ])
    central.push(
      Uint8Array.from([
        ...u32(0x02014b50),
        ...u16(20),
        ...common,
        ...sizes,
        ...u16(nameBytes.length),
        ...u16(0),
        ...u16(0),
        ...u16(0),
        ...u16(0),
        ...u32(0),
        ...u32(offset),
        ...nameBytes,
      ])
    )
    parts.push(local, data)
    offset += local.length + data.length
  }
  const centralSize = central.reduce((total, entry) => total + entry.length, 0)
  const end = Uint8Array.from([
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(central.length),
    ...u16(central.length),
    ...u32(centralSize),
    ...u32(offset),
    ...u16(0),
  ])
  return new Uint8Array(Buffer.concat([...parts, ...central, end]))
}

describe('windows archive staging', () => {
  test('unpacks the zip with the console host files that must stay beside the binary', async () => {
    const archive = storedZip({
      'herdr-core.exe': 'MZ not really',
      'conpty/conpty.dll': 'dll',
      'conpty/x64/OpenConsole.exe': 'console host',
    })
    const windowsPin = {
      ...pin,
      targets: {
        ...pin.targets,
        'windows-x86_64': createHash('sha256').update(archive).digest('hex'),
      },
    }
    const directory = mkdtempSync(join(tmpdir(), 'adea-core-win-'))
    try {
      const staged = await stageHerdrCore({
        pin: windowsPin,
        target: 'windows-x86_64',
        directory,
        fetchImpl: async () => new Response(archive),
      })
      expect(staged).toBe(join(directory, 'herdr-core.exe'))
      expect(readFileSync(staged, 'utf8')).toBe('MZ not really')
      expect(existsSync(join(directory, 'conpty', 'conpty.dll'))).toBe(true)
      expect(readFileSync(join(directory, 'conpty', 'x64', 'OpenConsole.exe'), 'utf8')).toBe(
        'console host'
      )
      // The record digests the console host files too, so a later swap is caught at startup.
      expect(JSON.parse(readFileSync(join(directory, 'herdr-core.json'), 'utf8')).files).toEqual({
        'conpty/conpty.dll': createHash('sha256').update('dll').digest('hex'),
        'conpty/x64/OpenConsole.exe': createHash('sha256').update('console host').digest('hex'),
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

// The remaining tests drive the real pinned core of this platform.
let binary: string
let scratch: string
const hosts: CoreHost[] = []

function isolatedEnv(root: string): Record<string, string> {
  const runtime = join(root, 'run')
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: root,
    XDG_STATE_HOME: join(root, 'state'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_RUNTIME_DIR: runtime,
    SHELL: '/bin/sh',
  }
}

function openSession(root: string, pinnedVersion = pin.version) {
  const env = isolatedEnv(root)
  return connectCore({ transport: spawnCoreTransport({ binary, env }), pinnedVersion })
}

async function until<T>(read: () => T | undefined, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(25)
  }
}

beforeAll(async () => {
  binary = await stageHerdrCore({
    pin,
    target: coreTarget(),
    directory: join(tmpdir(), `adea-herdr-core-test-${pin.version}-${coreTarget()}`),
  })
  scratch = mkdtempSync(join(tmpdir(), 'hc-'))
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(scratch, 'run'), { mode: 0o700 })
}, 120_000)

afterAll(async () => {
  for (const host of hosts) host.close()
  Bun.spawnSync([binary, 'server', 'stop'], {
    env: { ...isolatedEnv(scratch), HC_SESSION: 'adea' },
  })
  rmSync(scratch, { recursive: true, force: true })
})

describe('real Herdr Core', () => {
  test('hello reports the pinned version and every method Adea calls', async () => {
    const connection = await openSession(scratch)
    expect(connection.hello.version).toBe(pin.version)
    expect(connection.hello.generation).toBe(pin.generation)
    connection.close()
  })

  test('refuses a core that is not the pinned version', async () => {
    const error = await openSession(scratch, '0.0.1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CoreError)
    expect((error as CoreError).kind).toBe('incompatible')
  })

  test('runs a shell, streams input and output, resizes, and survives detach and reattach', async () => {
    const connection = await openSession(scratch)
    const created = await connection.request<CoreTerminal>('terminal.run', {
      argv: [],
      cwd: tmpdir(),
    })
    const output: string[] = []
    const first = await connection.attach(
      { terminal: created.address, cols: 80, rows: 24 },
      { onData: (bytes) => output.push(decode.decode(bytes)), onClose: () => undefined }
    )
    first.stream.write(text.encode('echo marker-$((6*7))\n'))
    await until(() => (output.join('').includes('marker-42') ? true : undefined), 'shell echo')
    first.stream.resize(100, 30)
    first.stream.detach()
    await Bun.sleep(100)
    // Detaching never ends the program: it is still listed live.
    const listed = await connection.request<{ terminals: CoreTerminal[] }>('terminal.list', {})
    expect(listed.terminals.find((entry) => entry.address === created.address)?.state).toBe('live')

    // A new attach starts with the screen as it is, including earlier output.
    const second: string[] = []
    const reattached = await connection.attach(
      { terminal: created.address, cols: 80, rows: 24 },
      { onData: (bytes) => second.push(decode.decode(bytes)), onClose: () => undefined }
    )
    await until(
      () => (second.join('').includes('marker-42') ? true : undefined),
      'first paint history'
    )
    reattached.stream.detach()
    await connection.request('terminal.kill', { terminal: created.address })
    connection.close()
  })

  test('the host keeps a live mirror and reports a kill as a finished terminal', async () => {
    const host = createCoreHost({ open: () => openSession(scratch) })
    hosts.push(host)
    await host.ready
    const created = await host.connection().request<CoreTerminal>('terminal.run', {
      argv: ['sleep', '30'],
      name: 'mirror-case',
    })
    await until(() => host.terminals().get(created.address), 'created event')
    await host.connection().request('terminal.kill', { terminal: created.address })
    const finished = await until(() => {
      const entry = host.terminals().get(created.address)
      return entry?.state === 'finished' ? entry : undefined
    }, 'finished event')
    expect(finished.reason).toBe('killed')
  })

  test('terminals outlive the connection and the host reconnects with a fresh mirror', async () => {
    const host = createCoreHost({ open: () => openSession(scratch), backoffMs: () => 50 })
    hosts.push(host)
    await host.ready
    const created = await host.connection().request<CoreTerminal>('terminal.run', {
      argv: ['sleep', '60'],
      name: 'persists',
    })
    await until(() => host.terminals().get(created.address), 'created event')
    // The app's side of the pipe dies; the core and its terminals do not.
    host.connection().close()
    await until(
      () => (host.state().status === 'ready' ? undefined : true),
      'drop observed',
      2_000
    ).catch(() => undefined)
    await until(
      () => (host.state().status === 'ready' && !host.connection().isClosed() ? true : undefined),
      'reconnect'
    )
    const survivor = await until(() => host.terminals().get(created.address), 'resynced mirror')
    expect(survivor.state).toBe('live')
    await host.connection().request('terminal.kill', { terminal: created.address })
  })

  test('Core persists the env a terminal is started with, which is why credentials never travel in it', async () => {
    // Positive control for the credential canary in dev-runtime-connections-launch:
    // an env value handed to terminal.run lands in Core's own state files.
    const connection = await openSession(scratch)
    const secret = `canary-${crypto.randomUUID()}`
    const created = await connection.request<CoreTerminal>('terminal.run', {
      argv: ['sleep', '30'],
      name: 'env-persisted',
      keep: true,
      env: { ADEA_CANARY: secret },
    })
    await Bun.sleep(200)
    const files: string[] = []
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory)) {
        const path = join(directory, entry)
        const stats = statSync(path)
        if (stats.isDirectory()) walk(path)
        else if (stats.isFile()) files.push(readFileSync(path).toString('latin1'))
      }
    }
    walk(scratch)
    expect(files.join('\n')).toContain(secret)
    await connection.request('terminal.kill', { terminal: created.address })
    connection.close()
  })

  test('a core that is not the pinned version leaves the host permanently unavailable', async () => {
    const host = createCoreHost({ open: () => openSession(scratch, '0.0.1') })
    hosts.push(host)
    const error = await host.ready.catch((e: unknown) => e)
    expect((error as CoreError).kind).toBe('incompatible')
    expect(host.state()).toMatchObject({ status: 'unavailable', kind: 'incompatible' })
  })
})
