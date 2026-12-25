import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { coreTarget, socketSafeTempBase, stageHerdrCore } from '../../../scripts/herdr-core.ts'
import {
  CoreError,
  connectCore,
  isOlderCore,
  type CoreConnection,
  type CoreTransport,
} from './connection'
import { createFrameDecoder, encodeFrame, FRAME_KIND } from './frames'
import { createCoreHost, type CoreHost } from './host'
import { applyEvent, mirrorFromSnapshot } from './mirror'
import pin from './pin.json' with { type: 'json' }
import { ADEA_CORE_SESSION, spawnCoreTransport } from './transport'
import { REQUIRED_METHODS, type CoreTerminal, type HelloResult } from './types'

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

function hello(version: string, generation = pin.generation): HelloResult {
  return {
    core: { id: 'core-1', name: 'here' },
    features: ['framed', 'attach'],
    framed: true,
    generation,
    methods: [...REQUIRED_METHODS],
    version,
  }
}

/** A core that answers `hello` with `reply` and records every later request by method. */
function scriptedCore(reply: HelloResult): { transport: CoreTransport; methods: string[] } {
  const methods: string[] = []
  let onData: ((bytes: Uint8Array) => void) | undefined
  const closers: (() => void)[] = []
  let closed = false
  let framed = false
  const frames = createFrameDecoder()
  const answer = (message: { id: number; method: string }) => {
    methods.push(message.method)
    const result = message.method === 'hello' ? reply : { stopped: true }
    const body = text.encode(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    queueMicrotask(() => {
      if (closed) return
      if (!framed) {
        framed = true
        onData?.(new Uint8Array([...body, 0x0a]))
      } else onData?.(encodeFrame(0, FRAME_KIND.data, body))
    })
  }
  const transport: CoreTransport = {
    write: (bytes) => {
      if (!framed) answer(JSON.parse(decode.decode(bytes)))
      else for (const frame of frames(bytes)) answer(JSON.parse(decode.decode(frame.payload)))
    },
    onData: (callback) => {
      onData = callback
    },
    onClose: (callback) => {
      closers.push(callback)
    },
    close: () => {
      if (closed) return
      closed = true
      for (const callback of closers) callback()
    },
  }
  return { transport, methods }
}

describe('a core left behind by an in-place update', () => {
  test('only an older release than the pin counts as older', () => {
    expect(isOlderCore(hello('0.1.15'), '0.1.16')).toBe(true)
    expect(isOlderCore(hello('0.1.16'), '0.1.16')).toBe(false)
    expect(isOlderCore(hello('0.2.0'), '0.1.16')).toBe(false)
    expect(isOlderCore(hello('0.1.9'), '0.1.16')).toBe(true)
    expect(isOlderCore(hello('9.9.9', pin.generation - 1), '0.1.16')).toBe(true)
    expect(isOlderCore(hello('0.0.1', pin.generation + 1), '0.1.16')).toBe(false)
  })

  test('an older core is asked for a planned restart and the caller is told to dial again', async () => {
    const core = scriptedCore(hello('0.1.15'))
    const error = await connectCore({
      transport: core.transport,
      pinnedVersion: '0.1.16',
      replaceOlderCore: true,
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CoreError)
    expect((error as CoreError).kind).toBe('replaced')
    // A planned restart keeps programs running; `server.stop` would end them.
    expect(core.methods).toEqual(['hello', 'server.restart'])
  })

  test('a newer core is never restarted: it belongs to a newer Adea', async () => {
    const core = scriptedCore(hello('0.1.17'))
    const error = await connectCore({
      transport: core.transport,
      pinnedVersion: '0.1.16',
      replaceOlderCore: true,
    }).catch((e: unknown) => e)
    expect((error as CoreError).kind).toBe('incompatible')
    expect(core.methods).toEqual(['hello'])
  })

  test('without the option an older core is refused and left alone', async () => {
    const core = scriptedCore(hello('0.1.15'))
    const error = await connectCore({ transport: core.transport, pinnedVersion: '0.1.16' }).catch(
      (e: unknown) => e
    )
    expect((error as CoreError).kind).toBe('incompatible')
    expect(core.methods).toEqual(['hello'])
  })

  test('the host dials again after a replacement, and gives up on a core that will not go', async () => {
    let opens = 0
    const host = createCoreHost({
      open: async () => {
        opens += 1
        throw new CoreError('replaced', 'Herdr Core 0.1.15 is running; Adea pins 0.1.16')
      },
      backoffMs: () => 1,
    })
    const error = await host.ready.catch((e: unknown) => e)
    expect((error as CoreError).kind).toBe('incompatible')
    expect(host.state()).toMatchObject({ status: 'unavailable', kind: 'incompatible' })
    expect(opens).toBe(3)
  })

  test('a connection whose subscribe fails is closed before the host dials again', async () => {
    let opens = 0
    let closes = 0
    const host = createCoreHost({
      open: async () => {
        opens += 1
        if (opens > 2) throw new CoreError('incompatible', 'stop dialing')
        return {
          subscribe: async () => {
            throw new CoreError('timeout', 'Herdr Core did not answer events.subscribe')
          },
          close: () => {
            closes += 1
          },
        } as unknown as CoreConnection
      },
      backoffMs: () => 1,
    })
    await host.ready.catch(() => undefined)
    expect(opens).toBe(3)
    // One `herdr-core connect` helper per failed dial would otherwise stay alive forever.
    expect(closes).toBe(2)
  })

  test('a terminal listener that throws while the first snapshot lands does not fail the dial', async () => {
    let opens = 0
    const host = createCoreHost({
      open: async () => {
        opens += 1
        return {
          hello: { version: pin.version, core: { id: 'core' } },
          subscribe: async () => ({
            seq: 1,
            terminals: [{ address: 't1', state: 'live', pid: 7 }],
          }),
          onClose: () => undefined,
          close: () => undefined,
          isClosed: () => false,
        } as unknown as CoreConnection
      },
      backoffMs: () => 1,
    })
    // What core-terminals.ts did: write a label through `connection()` while the mirror is built,
    // before the host hands the connection out, so the dial failed and was retried forever.
    host.onTerminals(() => {
      host.connection()
    })
    await host.ready
    expect(opens).toBe(1)
    expect(host.state()).toMatchObject({ status: 'ready' })
    host.close()
  })
})

// The remaining tests drive the real pinned core of this platform.
let binary: string
let scratch: string
const hosts: CoreHost[] = []
const updateRoots: string[] = []

/** Herdr Core 0.1.15, the release before the pin, digests taken from releases.herdr.dev. */
const PREVIOUS_CORE_PIN = {
  ...pin,
  version: '0.1.15',
  targets: {
    'linux-aarch64': 'e4939faa57cd1597eb2a07ea34b84cc8f861992c943a08f5e685b41d4d0bfa4f',
    'linux-x86_64': 'efbb1382da3d5053cb20c60c166a62ec34e73d8299977fb1f5abed28ddec8d66',
    'macos-aarch64': '47eba8367e0626a1efced8795fcb03d5434b2541c5a84d78c50cc02c8fb49fc8',
    'macos-x86_64': '55acac7e0ba75c829028655cd7e7964d138b10a03946fd73628508a2821b1118',
    'windows-x86_64': '8a1bc80030c93e76a0c77295c641d4f939aa56e36925ff7421d24c13e74a690e',
  },
}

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
  scratch = mkdtempSync(join(socketSafeTempBase(), 'hc-'))
  mkdirSync(join(scratch, 'run'), { mode: 0o700 })
}, 120_000)

afterAll(async () => {
  for (const host of hosts) host.close()
  for (const root of [scratch, ...updateRoots]) {
    Bun.spawnSync([binary, 'server', 'stop'], {
      env: { ...isolatedEnv(root), HC_SESSION: ADEA_CORE_SESSION },
    })
  }
  for (const root of updateRoots) rmSync(root, { recursive: true, force: true })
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

  // Credit paces a viewer (schema "Framed mode"): Core sends at most the window a viewer holds, and
  // more only as credit comes back. Terminal reads return credit as the renderer takes output, so a
  // renderer that stops reading stops the program instead of growing the app's memory.
  test('a viewer that returns no credit gets its initial window, then more only with credit', async () => {
    const connection = await openSession(scratch)
    const created = await connection.request<CoreTerminal>('terminal.run', {
      argv: ['sh', '-c', 'exec yes'],
      cwd: tmpdir(),
    })
    let received = 0
    const viewer = await connection.attach(
      { terminal: created.address, cols: 80, rows: 24 },
      {
        onData: (bytes) => {
          received += bytes.byteLength
        },
        onClose: () => undefined,
        manualCredit: true,
      }
    )
    await until(() => (received >= 256 * 1024 ? true : undefined), 'the initial window')
    const window = received
    await Bun.sleep(500)
    // The pinned core's initial window is 256 KiB (docs/specs/dev-runtime.md, Output and replay).
    expect(window).toBe(256 * 1024)
    // Core pauses rather than drops: nothing more arrives until credit is returned.
    expect(received).toBe(window)
    viewer.stream.credit(1024 * 1024)
    await until(
      () => (received >= window + 512 * 1024 ? true : undefined),
      'credited output',
      10_000
    )
    viewer.stream.detach()
    await connection.request('terminal.kill', { terminal: created.address })
    connection.close()
  })

  // adea#348 Q36, Core's side: the last viewer's detach (an app quit) resizes the PTY to Core's
  // headless size, so the shell redraws its prompt for 200 columns with nobody watching and a
  // relaunched viewer that attaches at Core's size gets a 200x120 first paint. The app attaches at
  // its pane's size instead (runtime-connection.ts). When Core keeps the last viewer's size, this
  // test fails: drop the workaround's comments with it.
  test('the last viewer detaching returns the terminal to the headless 200x120', async () => {
    const connection = await openSession(scratch)
    const created = await connection.request<CoreTerminal>('terminal.run', {
      argv: ['sleep', '30'],
      cwd: tmpdir(),
    })
    const sizeOf = async () => {
      const listed = await connection.request<{ terminals: CoreTerminal[] }>('terminal.list', {})
      const entry = listed.terminals.find((record) => record.address === created.address)
      return entry ? `${entry.cols}x${entry.rows}` : undefined
    }
    const viewer = await connection.attach(
      { terminal: created.address, cols: 100, rows: 30 },
      { onData: () => undefined, onClose: () => undefined }
    )
    expect(await sizeOf()).toBe('100x30')
    viewer.stream.detach()
    const deadline = Date.now() + 10_000
    let size = await sizeOf()
    while (size !== '200x120' && Date.now() < deadline) {
      await Bun.sleep(25)
      size = await sizeOf()
    }
    expect(size).toBe('200x120')
    await connection.request('terminal.kill', { terminal: created.address })
    connection.close()
  })

  // Core answers a program's colour questions itself, so it must know the viewer's colours: without
  // them it answers as a dark terminal and Vim draws a dark theme's text on a light pane.
  test("a program's colour questions get the viewer's colours, and the new ones after a switch", async () => {
    const connection = await openSession(scratch)
    const created = await connection.request<CoreTerminal>('terminal.run', {
      argv: [
        'bash',
        '-c',
        'stty raw -echo; while read -rsn1 _; do printf "\\e]11;?\\a"; IFS= read -rs -d $\'\\a\' bg; printf "\\e[?996n"; IFS= read -rs -d n mode; printf "[%q %q]" "$bg" "$mode"; done',
      ],
      cwd: tmpdir(),
    })
    const output: string[] = []
    const { stream } = await connection.attach(
      {
        terminal: created.address,
        cols: 80,
        rows: 24,
        display: { bg: '#ffffff', fg: '#101010', cursor: '#202020' },
      },
      { onData: (bytes) => output.push(decode.decode(bytes)), onClose: () => undefined }
    )
    const seen = () => output.join('')
    await Bun.sleep(300)
    stream.write(text.encode('x'))
    await until(() => (/\[.*\]/s.test(seen()) ? true : undefined), 'the first answers')
    expect(seen()).toContain("[$'\\E]11;rgb:ffff/ffff/ffff' $'\\E[?997;2']")
    output.length = 0
    stream.display({ bg: '#123456', fg: '#eeeeee', cursor: '#eeeeee' })
    await Bun.sleep(300)
    stream.write(text.encode('x'))
    await until(() => (/\[.*\]/s.test(seen()) ? true : undefined), 'the second answers')
    expect(seen()).toContain("[$'\\E]11;rgb:1212/3434/5656' $'\\E[?997;1']")
    stream.detach()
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
    // The preloaded child-process guard waits 3 s for a connection helper a test leaves open.
    host.close()
  })

  test('the mirror keeps hearing about terminals after more than one window of events', async () => {
    let connection: CoreConnection | undefined
    const host = createCoreHost({
      open: async () => (connection = await openSession(scratch)),
    })
    hosts.push(host)
    await host.ready
    const first = connection
    let bytes = 0
    host.onEvent((event) => (bytes += JSON.stringify(event).length))
    // Agents whose title changes all day long. Core sends one window of events (256 KiB) and holds
    // the rest back until that window is paid for.
    const spinners = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        host.connection().request<CoreTerminal>('terminal.run', {
          argv: [
            'sh',
            '-c',
            `pad=$(printf '%0200d' 0); i=0; while :; do i=$((i+1)); printf '\\033]0;%s %s\\007' "$i" "$pad"; sleep 0.02; done`,
          ],
          name: `titles-all-day-${index}`,
        })
      )
    )
    await until(() => (bytes > 600_000 ? true : undefined), 'two windows of events', 30_000)
    for (const spinner of spinners)
      await host.connection().request('terminal.kill', { terminal: spinner.address })
    const created = await host.connection().request<CoreTerminal>('terminal.run', {
      argv: ['sleep', '30'],
      name: 'after-the-titles',
    })
    await until(() => host.terminals().get(created.address), 'created event')
    expect(connection).toBe(first)
    await host.connection().request('terminal.kill', { terminal: created.address })
    host.close()
  }, 60_000)

  test('replies stay readable while events split a character between frames', async () => {
    const host = createCoreHost({ open: () => openSession(scratch) })
    hosts.push(host)
    await host.ready
    const connection = host.connection()
    const created = await connection.request<CoreTerminal>('terminal.run', {
      argv: ['sleep', '30'],
      name: 'wide-case',
    })
    // Events of 27 KB of three-byte characters: Core cuts them into frames without regard to text.
    for (let round = 0; round < 20; round += 1)
      await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          connection.request('terminal.label', {
            terminal: created.address,
            labels: { [`wide${index}`]: 'x'.repeat(index % 3) + '漢'.repeat(9_000) },
          })
        )
      )
    expect(connection.isClosed()).toBe(false)
    await connection.request('terminal.kill', { terminal: created.address })
    host.close()
  }, 30_000)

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
    host.close()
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

  test('after an in-place update the pinned core takes over the old core and its terminals', async () => {
    // The release before the pin, as a previous bundle would have carried it.
    const previous = await stageHerdrCore({
      pin: PREVIOUS_CORE_PIN,
      target: coreTarget(),
      directory: mkdtempSync(join(tmpdir(), 'adea-herdr-core-previous-')),
    })
    const root = mkdtempSync(join(socketSafeTempBase(), 'hc-update-'))
    mkdirSync(join(root, 'run'), { mode: 0o700 })
    updateRoots.push(root)
    const env = isolatedEnv(root)
    const old = await connectCore({
      transport: spawnCoreTransport({ binary: previous, env }),
      pinnedVersion: PREVIOUS_CORE_PIN.version,
    })
    const shell = await old.request<CoreTerminal>('terminal.run', { argv: [], cwd: tmpdir() })
    old.close()
    // The update replaced the bundle: only the running processes still hold the old binary.
    if (process.platform !== 'win32') rmSync(dirname(previous), { recursive: true, force: true })

    const host = createCoreHost({
      open: () =>
        connectCore({
          transport: spawnCoreTransport({ binary, env }),
          pinnedVersion: pin.version,
          replaceOlderCore: true,
        }),
      backoffMs: () => 100,
    })
    hosts.push(host)
    await host.ready
    expect(host.state()).toMatchObject({ status: 'ready', version: pin.version })
    expect(host.terminals().get(shell.address)?.state).toBe('live')
    // The adopted terminal still works: input reaches the program and its output comes back.
    const output: string[] = []
    const { stream } = await host
      .connection()
      .attach(
        { terminal: shell.address, cols: 80, rows: 24 },
        { onData: (bytes) => output.push(decode.decode(bytes)), onClose: () => undefined }
      )
    stream.write(text.encode('echo adopted-$((6*7))\n'))
    await until(() => (output.join('').includes('adopted-42') ? true : undefined), 'adopted shell')
    stream.detach()
    await host.connection().request('terminal.kill', { terminal: shell.address })
    host.close()
  }, 120_000)

  test('a core that is not the pinned version leaves the host permanently unavailable', async () => {
    const host = createCoreHost({ open: () => openSession(scratch, '0.0.1') })
    hosts.push(host)
    const error = await host.ready.catch((e: unknown) => e)
    expect((error as CoreError).kind).toBe('incompatible')
    expect(host.state()).toMatchObject({ status: 'unavailable', kind: 'incompatible' })
  })
})
