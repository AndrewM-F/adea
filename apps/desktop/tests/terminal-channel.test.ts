// Issue #396 end-to-end over the real M10 gate: bootstrap → handshake →
// HMAC-proved execute → terminal create/attach/input through the adopted
// sidecar, single-use stream grants, byte-preserving stream routing, resync
// on uncovered sequences, and fail-closed refusals for wrong resource
// bindings, stale generations, and unauthorized worktree roots. The
// WebSocket plumbing itself is pinned by shell-channel.test.ts.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { createHmac, randomUUID } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  decodeDevStreamGrant,
  devCommandProofMessage,
  devOperationDecoders,
  devOperationDefinitions,
  devStreamAttachProofMessage,
  type DevCommand,
  type DevReply,
  type DevStreamFrame,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import {
  CORE_INITIAL_WINDOW_BYTES,
  isTerminalReply,
  READ_WINDOW_BYTES,
  registerTerminalRuntime,
} from '../shell/src/dev-runtime/terminal/register'
import {
  createFileStreamRelay,
  FILE_STREAM_RELAY_EVENT,
} from '../shell/src/dev-runtime/stream-relay'
import type { CoreHost } from '../shell/src/herdr-core'
import { createTerminalBackend } from '../shell/src/dev-runtime/terminal/core-terminals'
import {
  resetTerminalAppearance,
  setTerminalAppearance,
} from '../shell/src/dev-runtime/terminal/terminal-appearance'
import { TERMINAL_LIMITS } from '../shell/src/dev-runtime/terminal/limits'
import { startTestCore, type TestCore } from './fixtures/real-core'

const SHELL_HOST = '127.0.0.1:4789'
const SHELL_ORIGIN = 'http://127.0.0.1:4789'
const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const otherScope: Scope = { ...scope, workspaceId: '00000000-0000-4000-8000-000000000099' }
const worktreeId = '00000000-0000-4000-8000-0000000000b0'
const runtimeSessionId = '00000000-0000-4000-8000-0000000000c0'

const WORKTREE_ROOT = join(tmpdir(), 'adea-terminal-channel-worktree')
/** A worktree whose record outlived its folder (a deleted /private/tmp root). */
const MISSING_WORKTREE_ID = '00000000-0000-4000-8000-0000000000b2'
const MISSING_WORKTREE_ROOT = join(tmpdir(), `adea-terminal-channel-gone-${randomUUID()}`)
const dataDirs: string[] = []
const cores: TestCore[] = []
afterEach(async () => {
  for (const core of cores.splice(0)) await core.stop()
})
afterAll(() => {
  for (const dir of dataDirs) rmSync(dir, { recursive: true, force: true })
})

/** Builds the envelope's terminal resource binding from the body target. */
function resourceFor(operation: string, body: Record<string, unknown>): DevCommand['resource'] {
  const idField = operation === 'dev.terminal.create' ? '' : 'terminalId'
  return {
    kind: 'terminal',
    id: body[idField] as string,
    generation: (body.expectedGeneration as number | undefined) ?? 1,
  }
}

/** Shell scripts the tests run as the machine's shell (Core runs `$SHELL` for a terminal with no program). */
function writeShell(directory: string, name: string, body: string): string {
  const path = join(directory, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  chmodSync(path, 0o755)
  return path
}

async function makeHarness(
  options: {
    /** The body of the shell script Core runs; default is a cooked-mode echo (`cat`). */
    shell?: (paths: { dir: string; flag: string; log: string }) => string
    now?: () => number
    scheduleHeartbeat?: (tick: () => void, intervalMs: number) => () => void
    interruptAgent?: (terminalId: string, generation: number) => Promise<boolean> | undefined
    onSessionInput?: (runtimeSessionId: string, terminalId: string) => void
    /** The login shell's file name, which says its kind. */
    shellName?: string
    /** How long a harness shell may stay silent before its line is typed. */
    harnessShellReadyTimeoutMs?: number
    /** The shell wrapper; none by default, so terminals run the script bare. */
    shellIntegration?: Parameters<typeof registerTerminalRuntime>[0]['shellIntegration']
    /** Which runtime sessions are Dev sessions; none unless given. */
    resolveSessionGeneration?: (runtimeSessionId: string) => number | undefined
    /** The sandbox sessions' panes and launch files. */
    sandbox?: Parameters<typeof registerTerminalRuntime>[0]['sandbox']
  } = {}
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-terminal-channel-'))
  dataDirs.push(dataDir)
  const runtimeRoot = join(dataDir, 'dev-runtime')
  mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 })
  mkdirSync(WORKTREE_ROOT, { recursive: true })
  const flag = join(dataDir, 'flag')
  const log = join(dataDir, 'log')
  const shellPath = writeShell(
    dataDir,
    options.shellName ?? 'shell.sh',
    options.shell?.({ dir: dataDir, flag, log }) ?? 'exec cat'
  )
  const core = await startTestCore({ shell: shellPath })
  cores.push(core)

  const authority = createChannelAuthority({ shellHost: SHELL_HOST, shellOrigin: SHELL_ORIGIN })
  // The gateway dependency is a registration seam; the WS plumbing is
  // covered by shell-channel.test.ts, so the provider is captured here.
  let streamProvider:
    | Parameters<ReturnType<typeof createChannelGateway>['registerStreamHandler']>[1]
    | null = null
  const gateway = {
    registerStreamHandler: (protocol: string, provider: NonNullable<typeof streamProvider>) => {
      if (protocol === 'terminal-bytes-v1') streamProvider = provider
    },
  }

  /** The app log lines the runtime wrote (input ownership, foreground). */
  const lines: string[] = []
  const registration = registerTerminalRuntime({
    authority,
    log: (line) => lines.push(line),
    gateway: gateway as never,
    core: core.host,
    scope,
    runtimeRoot,
    resolveWorktreeRoot: (id) =>
      id === worktreeId ? WORKTREE_ROOT : id === MISSING_WORKTREE_ID ? MISSING_WORKTREE_ROOT : null,
    now: options.now,
    scheduleHeartbeat: options.scheduleHeartbeat,
    shellDetection: shellsFor(shellPath),
    shellIntegration: options.shellIntegration ?? null,
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    ...(options.harnessShellReadyTimeoutMs !== undefined
      ? { harnessShellReadyTimeoutMs: options.harnessShellReadyTimeoutMs }
      : {}),
    ...(options.interruptAgent ? { interruptAgent: options.interruptAgent } : {}),
    ...(options.onSessionInput ? { onSessionInput: options.onSessionInput } : {}),
    ...(options.resolveSessionGeneration
      ? { resolveSessionGeneration: options.resolveSessionGeneration }
      : {}),
  })

  // A real handshake: identity + secret for HMAC-proved frames.
  const handshakeReply = authority.handshake(
    {
      schemaVersion: 1,
      method: 'dev.runtime.handshake.v1',
      requestId: randomUUID(),
      bootstrap: authority.issueLaunchBootstrap(),
      supportedProtocolVersions: ['1'],
      nonce: Buffer.from(randomUUID()).toString('base64url'),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    },
    { trusted: true }
  )
  if (!handshakeReply.ok) throw new Error('handshake failed')
  const identity = {
    channelId: handshakeReply.channelId,
    clientCredentialId: handshakeReply.clientCredentialId,
  }
  const secret = Buffer.from(handshakeReply.clientSecret, 'base64url')

  function execute(
    operation: keyof typeof devOperationDefinitions,
    body: Record<string, unknown>,
    overrides?: { scope?: Scope; resource?: DevCommand['resource'] }
  ): Promise<DevReply> {
    const definition = devOperationDefinitions[operation]
    const command: DevCommand = {
      schemaVersion: 1,
      operation,
      requestId: randomUUID(),
      nonce: Buffer.from(randomUUID()).toString('base64url'),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope: overrides?.scope ?? scope,
      capabilities: [...definition.capabilities],
      resource:
        overrides?.resource ?? (definition.resource ? resourceFor(operation, body) : undefined),
      body,
    }
    return authority.execute(
      {
        channelId: identity.channelId,
        clientCredentialId: identity.clientCredentialId,
        command,
        proof: createHmac('sha256', secret)
          .update(
            devCommandProofMessage({
              channelId: identity.channelId,
              clientCredentialId: identity.clientCredentialId,
              command,
            }),
            'utf8'
          )
          .digest('base64url'),
      },
      { trusted: true }
    )
  }

  async function createTerminal(
    terminalId?: string,
    overrides?: { scope?: Scope; worktreeId?: string }
  ): Promise<string> {
    const id = terminalId ?? randomUUID()
    const reply = await execute(
      'dev.terminal.create',
      {
        runtimeSessionId,
        worktreeId: overrides?.worktreeId ?? worktreeId,
        cols: 80,
        rows: 24,
      },
      { scope: overrides?.scope }
    )
    if (!reply.ok) throw new Error(`create failed: ${JSON.stringify(reply.error)}`)
    devOperationDecoders['dev.terminal.create'].reply(reply)
    const record = reply.value as { id: string }
    if (terminalId && record.id !== id) throw new Error('unexpected terminal id')
    return record.id
  }

  function openStream(grant: unknown): {
    frames: DevStreamFrame[]
    send: (frame: DevStreamFrame) => void
    closes: string[]
    /** The client goes away (a pop-out window closed). */
    end: () => void
  } {
    const frames: DevStreamFrame[] = []
    const closes: string[] = []
    const decoded = decodeDevStreamGrant(grant)
    const session = {
      grant: decoded,
      inbound: { accept: () => ({ ok: true }), markClosed: () => {} },
      send: (frame: DevStreamFrame) => {
        frames.push(frame)
      },
      close: (code: string, reason?: string) => closes.push(`${code}: ${reason ?? ''}`),
      onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
      onClose: undefined as (() => void) | undefined,
    }
    ;(streamProvider as NonNullable<typeof streamProvider>)(session as never)
    return {
      frames,
      closes,
      send: (frame) => session.onFrame?.(frame),
      end: () => session.onClose?.(),
    }
  }

  return {
    authority,
    registration,
    core,
    flag,
    log,
    lines,
    runtimeRoot,
    identity,
    secret,
    execute,
    createTerminal,
    openStream,
    streamProvider: () => streamProvider,
  }
}

async function until<T>(read: () => T | undefined | false, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(10)
  }
}

const text = new TextDecoder()
const encoder = new TextEncoder()

function dataBytes(frames: DevStreamFrame[]): Uint8Array {
  const parts = frames.flatMap((frame) => (frame.type === 'data' ? [frame.bytes] : []))
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.byteLength
  }
  return joined
}

function contains(haystack: Uint8Array, needle: number[]): boolean {
  outer: for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    for (let index = 0; index < needle.length; index += 1)
      if (haystack[start + index] !== needle[index]) continue outer
    return true
  }
  return false
}

async function readGrant(
  harness: Awaited<ReturnType<typeof makeHarness>>,
  terminalId: string,
  fromSequence = '0'
) {
  const reply = await harness.execute('dev.terminal.attach', {
    terminalId,
    expectedGeneration: 1,
    direction: 'read',
    fromSequence,
  })
  if (!reply.ok) throw new Error(`attach failed: ${JSON.stringify(reply.error)}`)
  return decodeDevStreamGrant(reply.value)
}

async function writeGrant(harness: Awaited<ReturnType<typeof makeHarness>>, terminalId: string) {
  const reply = await harness.execute('dev.terminal.input', {
    terminalId,
    expectedGeneration: 1,
    direction: 'write',
  })
  if (!reply.ok) throw new Error(`input grant failed: ${JSON.stringify(reply.error)}`)
  return decodeDevStreamGrant(reply.value)
}

/**
 * A terminal read stream as the desktop renderer gets one: the relay runs the real attach contract,
 * the frames cross the page's multiplexed event stream, and the page's acknowledgements come back
 * through the relay's frame path. A page with `reads: false` neither reads its event stream nor
 * acknowledges anything.
 */
async function relayedRead(
  harness: Awaited<ReturnType<typeof makeHarness>>,
  terminalId: string,
  page: { reads: boolean }
) {
  const { authority, identity, secret } = harness
  const gateway = createChannelGateway({
    authority,
    invoke: () => ({ ok: false, error: 'not used by this test' }),
    shellOrigin: SHELL_ORIGIN,
  })
  const relay = createFileStreamRelay({
    authority,
    providerFor: (protocol) =>
      protocol === 'terminal-bytes-v1' ? (harness.streamProvider() ?? undefined) : undefined,
    publish: (event, payload, json) => gateway.publish(event, payload, json),
    listening: (listener) => gateway.isListening(FILE_STREAM_RELAY_EVENT, listener.channelId),
  })
  // The page's event stream opens before the relay publishes anything, as the bridge's does.
  const { token } = authority.mintEventsToken(identity, FILE_STREAM_RELAY_EVENT)
  const response = await gateway.handle(
    new Request(
      `${SHELL_ORIGIN}/__adea/events?event=${FILE_STREAM_RELAY_EVENT}&channel=${identity.channelId}&credential=${identity.clientCredentialId}&token=${token}&mux=1`,
      { headers: { host: SHELL_HOST, origin: SHELL_ORIGIN } }
    ),
    () => false
  )
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  const grant = await readGrant(harness, terminalId)
  const attach = {
    schemaVersion: 1,
    grantId: grant.grantId,
    requestId: randomUUID(),
    nonce: Buffer.from(randomUUID()).toString('base64url'),
    fromSequence: '0',
    proof: '',
  }
  attach.proof = createHmac('sha256', secret)
    .update(devStreamAttachProofMessage({ channelId: identity.channelId, attach }), 'utf8')
    .digest('base64url')
  expect((await relay.open({ identity, attach })).status).toBe('granted')

  let received = 0
  const closes: string[] = []
  const onMessage = (message: {
    event?: string
    payload?: {
      streamId?: string
      frame?: { type?: string; sequence?: string; bytes?: string; code?: string }
    }
  }) => {
    const frame = message.payload?.frame
    if (message.event !== FILE_STREAM_RELAY_EVENT || message.payload?.streamId !== grant.grantId)
      return
    if (!frame) return
    if (frame.type === 'close') closes.push(frame.code ?? '')
    if (frame.type !== 'data') return
    const bytes = Buffer.from(frame.bytes ?? '', 'base64').byteLength
    received += bytes
    // The page takes each frame as it arrives and acknowledges the bytes it took.
    relay.frame({
      identity,
      streamId: grant.grantId,
      frame: { type: 'ack', throughSequence: frame.sequence, availableCreditBytes: bytes },
    })
  }
  if (page.reads) {
    void (async () => {
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const chunk = await reader.read().catch(() => ({ done: true, value: undefined }))
        if (chunk.done || !chunk.value) return
        buffer += decoder.decode(chunk.value, { stream: true })
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          const line = block.split('\n').find((entry) => entry.startsWith('data: '))
          if (line) onMessage(JSON.parse(line.slice('data: '.length)))
        }
      }
    })()
  }
  return {
    gateway,
    received: () => received,
    closes: () => closes,
    stop: () => reader.cancel().catch(() => undefined),
  }
}

/** A fixed set of shells: the test's script is the login shell, and zsh, bash and fish are installed. */
function shellsFor(loginShell: string) {
  return {
    accountShell: () => loginShell,
    env: {},
    readEtcShells: () => '/bin/zsh\n/bin/bash\n/bin/sh\n',
    isExecutable: (path: string) =>
      [loginShell, '/bin/zsh', '/bin/bash', '/bin/sh', '/opt/homebrew/bin/fish'].includes(path),
    realpath: (path: string) => path,
  }
}

const RECORD_INPUT = (paths: { log: string }) => `stty raw -echo\nexec cat > '${paths.log}'`

describe('terminal runtime over the m10 gate', () => {
  test('a message for an agent is refused while another shell is in front of the terminal', async () => {
    const harness = await makeHarness({ shell: () => 'bash --norc --noprofile -i; exit 0' })
    const sessionId = randomUUID()
    const created = await harness.execute('dev.terminal.create', {
      runtimeSessionId: sessionId,
      worktreeId,
      cols: 80,
      rows: 24,
    })
    expect(created.ok).toBe(true)
    const inFront = () =>
      [...harness.core.host.terminals().values()].some((entry) => entry.foreground?.name === 'bash')
    for (let tries = 0; tries < 200 && !inFront(); tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 25))
    expect(inFront()).toBe(true)
    expect(
      await harness.registration.deliverPrompt({
        runtimeSessionId: sessionId,
        prompt: 'first message',
      })
    ).toMatchObject({ ok: false, code: 'invalid_state' })
  })

  test('a sandbox harness gets a first message through a script in the guest, never as typed text', async () => {
    const written: string[] = []
    const directory = mkdtempSync(join(tmpdir(), 'adea-sandbox-pane-'))
    dataDirs.push(directory)
    const log = join(directory, 'typed')
    const harness = await makeHarness({
      sandbox: {
        isSandboxSession: () => true,
        launch: async () => ({
          argv: ['/bin/sh', '-c', `stty raw -echo; exec cat > '${log}'`],
          env: {},
          wrapped: false,
        }),
        writeLaunchScript: async (_session, _terminal, line) => {
          written.push(line)
          return '/home/agent/launch.sh'
        },
      },
    })
    const spawned = await harness.registration.spawnHarnessTerminal({
      runtimeSessionId: randomUUID(),
      worktreeId,
      shell: '/opt/claude/versions/2.1.346',
      family: 'claude-code',
      args: ['first line\nsecond line'],
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    const typed = '. /home/agent/launch.sh\r'
    for (let tries = 0; tries < 200; tries += 1) {
      if (existsSync(log) && readFileSync(log, 'utf8').length >= typed.length) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(readFileSync(log, 'utf8').replace('\n', '\r')).toBe(typed)
    expect(written).toEqual(["claude 'first line\nsecond line'"])
    // A sandbox's plain shell does not say whether the harness has the terminal.
    expect(harness.registration.harnessInFront(spawned.terminalId, 1)).toBe(false)
  })

  test('shell profiles advertise the installed login shells', async () => {
    const harness = await makeHarness()
    const reply = await harness.execute('dev.terminal.shellProfiles', {})
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    devOperationDecoders['dev.terminal.shellProfiles'].reply(reply)
    const page = reply.value as {
      items: Array<{ label: string; builtin: boolean; argv: string[] }>
    }
    // The login shell comes first; sh stand-ins stay out; each runs as a login shell.
    expect(page.items.map((profile) => profile.label)).toEqual(['shell.sh', 'zsh', 'bash', 'fish'])
    expect((page.items[0] as { login?: boolean }).login).toBe(true)
    for (const profile of page.items) {
      expect(profile.builtin).toBe(true)
      expect(profile.argv).toHaveLength(2)
      expect(profile.argv[1]).toBe('-l')
    }
  })

  test('create honours an advertised shellProfileId and refuses an unknown one', async () => {
    const harness = await makeHarness()
    const profilesReply = await harness.execute('dev.terminal.shellProfiles', {})
    if (!profilesReply.ok) throw new Error('shell profiles unavailable')
    const profiles = (profilesReply.value as { items: Array<{ id: string; argv: string[] }> }).items
    expect(profiles.length).toBeGreaterThan(0)
    const chosen = profiles.find((profile) => profile.argv[0] === '/bin/bash')!

    const explicit = await harness.execute('dev.terminal.create', {
      runtimeSessionId,
      worktreeId,
      cols: 80,
      rows: 24,
      shellProfileId: chosen.id,
    })
    expect(explicit.ok).toBe(true)
    if (!explicit.ok) return
    devOperationDecoders['dev.terminal.create'].reply(explicit)
    const explicitId = (explicit.value as { id: string; shellProfileId?: string }).id
    expect((explicit.value as { shellProfileId?: string }).shellProfileId).toBe(chosen.id)
    // The profile's own shell is what Core runs.
    const ran = [...harness.core.host.terminals().values()].find(
      (entry) => entry.name === explicitId.replaceAll('-', '')
    )
    expect(ran?.argv).toEqual(chosen.argv)

    // Without a profile the account's login shell runs.
    const implicit = await harness.execute('dev.terminal.create', {
      runtimeSessionId,
      worktreeId,
      cols: 80,
      rows: 24,
    })
    expect(implicit.ok).toBe(true)
    if (implicit.ok) {
      expect((implicit.value as { shellProfileId?: string }).shellProfileId).toBe(profiles[0]!.id)
    }

    const listReply = await harness.execute('dev.terminal.list', { worktreeId })
    if (!listReply.ok) throw new Error('list failed')
    devOperationDecoders['dev.terminal.list'].reply(listReply)
    const listed = (listReply.value as { items: Array<{ shellProfileId?: string }> }).items
    expect(listed.map((terminal) => terminal.shellProfileId)).toContain(chosen.id)

    // An unknown profile never falls back to another shell.
    const unknown = await harness.execute('dev.terminal.create', {
      runtimeSessionId,
      worktreeId,
      cols: 80,
      rows: 24,
      shellProfileId: '00000000-0000-4000-8000-0000000000ee',
    })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.error.code).toBe('not_found')
  })

  test('a paired machine may watch only a Dev session’s terminal (round-2 N2)', async () => {
    const viewer = {
      generation: 1,
      onData: () => undefined,
      onClose: () => undefined,
    }
    // A terminal with no Dev session behind it is this machine's person's own shell.
    const own = await makeHarness()
    const shell = await own.createTerminal()
    expect(own.registration.peerMaySee(shell)).toBe(false)
    expect(own.registration.isDevSession(runtimeSessionId)).toBe(false)
    await expect(
      own.registration.openPeerViewer({ ...viewer, terminalId: shell })
    ).rejects.toMatchObject({ code: 'not_found' })

    const dev = await makeHarness({
      resolveSessionGeneration: (id) => (id === runtimeSessionId ? 1 : undefined),
    })
    const terminal = await dev.createTerminal()
    expect(dev.registration.isDevSession(runtimeSessionId)).toBe(true)
    expect(dev.registration.isDevSession('00000000-0000-4000-8000-0000000000c1')).toBe(false)
    expect(dev.registration.peerMaySee(terminal)).toBe(true)
    expect(dev.registration.peerMaySee('not-a-terminal')).toBe(false)
    const opened = await dev.registration.openPeerViewer({ ...viewer, terminalId: terminal })
    opened.detach()
  })

  test('create, list, resize, interrupt, and terminate round-trip through Core', async () => {
    const harness = await makeHarness({
      shell: ({ log }) =>
        `trap 'echo interrupted >> "${log}"' INT\necho ready > "${log}.ready"\nwhile :; do sleep 0.05; done`,
    })
    const terminalId = await harness.createTerminal()
    const listReply = await harness.execute('dev.terminal.list', { worktreeId })
    if (listReply.ok) {
      devOperationDecoders['dev.terminal.list'].reply(listReply)
      const items = (
        listReply.value as { items: Array<{ id: string; state: string; worktreeId: string }> }
      ).items
      expect(items.map((terminal) => terminal.id)).toEqual([terminalId])
      expect(items[0]!.state).toBe('running')
      expect(items[0]!.worktreeId).toBe(worktreeId)
    }
    // The size Core applies is the viewer's: attach, then resize.
    const stream = harness.openStream(await readGrant(harness, terminalId))
    await until(() => stream.frames.length > 0 || undefined, 'first paint')
    const resizeReply = await harness.execute('dev.terminal.resize', {
      terminalId,
      expectedGeneration: 1,
      cols: 120,
      rows: 40,
    })
    expect(resizeReply.ok).toBe(true)
    const name = terminalId.replaceAll('-', '')
    await until(() => {
      const entry = [...harness.core.host.terminals().values()].find((e) => e.name === name)
      return entry?.cols === 120 && entry.rows === 40 ? entry : undefined
    }, 'Core to apply the resize')

    // An interrupt before the shell has installed its trap would end it, not be seen.
    await until(() => existsSync(`${harness.log}.ready`), 'the program to install its trap')
    const signalReply = await harness.execute('dev.terminal.signal', {
      terminalId,
      expectedGeneration: 1,
      signal: 'interrupt',
    })
    expect(signalReply.ok).toBe(true)
    // The program saw a real interrupt.
    await until(
      () => existsSync(harness.log) && readFileSync(harness.log, 'utf8').includes('interrupted'),
      'the program to see the interrupt'
    )

    const terminateReply = await harness.execute('dev.terminal.terminate', {
      terminalId,
      expectedGeneration: 1,
      confirmationId: 'user-requested',
    })
    expect(terminateReply.ok).toBe(true)
    await until(() => {
      const entry = [...harness.core.host.terminals().values()].find((e) => e.name === name)
      return entry?.state === 'finished' || entry?.pid === undefined ? true : undefined
    }, 'the program to end')
  })

  test('an agent with its own stop is stopped that way, not by a key that would close it', async () => {
    let answer = true
    const stopped: unknown[] = []
    const harness = await makeHarness({
      shell: ({ log }) =>
        `trap 'echo interrupted >> "${log}"' INT\necho ready > "${log}.ready"\nwhile :; do sleep 0.05; done`,
      interruptAgent: (terminalId, generation) => {
        stopped.push([terminalId, generation])
        return Promise.resolve(answer)
      },
    })
    const terminalId = await harness.createTerminal()
    await until(() => existsSync(`${harness.log}.ready`), 'the program to install its trap')
    const stop = () =>
      harness.execute('dev.terminal.signal', {
        terminalId,
        expectedGeneration: 1,
        signal: 'interrupt',
      })
    expect((await stop()).ok).toBe(true)
    expect(stopped).toEqual([[terminalId, 1]])
    // Not answered: said so, and still no key pressed.
    answer = false
    expect((await stop()).ok).toBe(false)
    expect(existsSync(harness.log) ? readFileSync(harness.log, 'utf8') : '').not.toContain(
      'interrupted'
    )
  })

  test('create fails closed for unauthorized worktrees and foreign scopes', async () => {
    const harness = await makeHarness()
    const badWorktree = await harness.execute('dev.terminal.create', {
      runtimeSessionId,
      worktreeId: '00000000-0000-4000-8000-0000000000b1',
      cols: 80,
      rows: 24,
    })
    expect(badWorktree).toMatchObject({ ok: false, error: { code: 'not_found' } })
    const foreign = await harness.execute(
      'dev.terminal.create',
      { runtimeSessionId, worktreeId, cols: 80, rows: 24 },
      { scope: otherScope }
    )
    expect(foreign).toMatchObject({ ok: false, error: { code: 'workspace_unavailable' } })
    // Neither refusal left a process behind.
    expect(harness.core.host.terminals().size).toBe(0)
  })

  test('create names a worktree folder that no longer exists instead of failing the shell', async () => {
    const harness = await makeHarness()
    const missing = await harness.execute('dev.terminal.create', {
      runtimeSessionId,
      worktreeId: MISSING_WORKTREE_ID,
      cols: 80,
      rows: 24,
    })
    expect(missing).toMatchObject({
      ok: false,
      error: { code: 'not_found', message: `Project folder is missing: ${MISSING_WORKTREE_ROOT}` },
    })
    expect(harness.core.host.terminals().size).toBe(0)
  })

  test('resource bindings are enforced: wrong id, kind, and stale generation', async () => {
    const harness = await makeHarness()
    const terminalId = await harness.createTerminal()
    const wrongId = await harness.execute(
      'dev.terminal.resize',
      {
        terminalId: '00000000-0000-4000-8000-0000000000b2',
        expectedGeneration: 1,
        cols: 100,
        rows: 30,
      },
      { resource: { kind: 'terminal', id: '00000000-0000-4000-8000-0000000000b2', generation: 1 } }
    )
    expect(wrongId).toMatchObject({ ok: false, error: { code: 'not_found' } })
    const stale = await harness.execute(
      'dev.terminal.resize',
      { terminalId, expectedGeneration: 7, cols: 100, rows: 30 },
      { resource: { kind: 'terminal', id: terminalId, generation: 7 } }
    )
    expect(stale).toMatchObject({ ok: false, error: { code: 'stale_generation' } })
    // A wrong resource kind cannot even reach a provider: the frame decoder
    // fails closed against the registry's terminal binding.
    const wrongKind = await harness.execute(
      'dev.terminal.resize',
      { terminalId, expectedGeneration: 1, cols: 100, rows: 30 },
      { resource: { kind: 'worktree', id: terminalId, generation: 1 } }
    )
    expect(wrongKind).toMatchObject({ ok: false, error: { code: 'invalid_state' } })
  })

  test('terminate without an explicit confirmation id is refused and ends nothing', async () => {
    const harness = await makeHarness()
    const terminalId = await harness.createTerminal()
    const reply = await harness.execute('dev.terminal.terminate', {
      terminalId,
      expectedGeneration: 1,
      confirmationId: 'no',
    })
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid_state' } })
    const entry = [...harness.core.host.terminals().values()][0]!
    expect(entry.state).toBe('live')
  })

  test('attach returns a single-use read grant bound to the channel and scope', async () => {
    const harness = await makeHarness()
    const terminalId = await harness.createTerminal()
    const reply = await harness.execute('dev.terminal.attach', {
      terminalId,
      expectedGeneration: 1,
      direction: 'read',
      fromSequence: '0',
    })
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    devOperationDecoders['dev.terminal.attach'].reply(reply)
    const grant = decodeDevStreamGrant(reply.value)
    expect(grant).toMatchObject({
      protocol: 'terminal-bytes-v1',
      direction: 'read',
      channelId: harness.identity.channelId,
      resource: { kind: 'terminal', id: terminalId, generation: 1 },
      fromSequence: '0',
    })
    // Consuming it through the authority's attach path works exactly once.
    const attach = {
      schemaVersion: 1,
      grantId: grant.grantId,
      requestId: randomUUID(),
      nonce: Buffer.from(randomUUID()).toString('base64url'),
      fromSequence: '0',
      proof: '',
    }
    attach.proof = createHmac('sha256', harness.secret)
      .update(
        devStreamAttachProofMessage({ channelId: harness.identity.channelId, attach }),
        'utf8'
      )
      .digest('base64url')
    const consumed = harness.authority.attachStream({ identity: harness.identity, attach })
    expect(consumed.grantId).toBe(grant.grantId)
    expect(() => harness.authority.attachStream({ identity: harness.identity, attach })).toThrow(
      'consumed'
    )
  })

  test('the stream starts with the screen and then carries the program bytes untouched', async () => {
    const harness = await makeHarness({
      // Waits for the test, then prints bytes that are not valid UTF-8.
      shell: ({ flag }) =>
        `printf 'ready\\n'\nwhile [ ! -e '${flag}' ]; do sleep 0.02; done\nprintf 'a\\377b\\n'\nexec cat`,
    })
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId))
    // The first paint carries what the program had already printed.
    await until(
      () => text.decode(dataBytes(stream.frames)).includes('ready') || undefined,
      'first paint'
    )
    const firstSequences = stream.frames.flatMap((f) => (f.type === 'data' ? [f.sequence] : []))
    expect(firstSequences[0]).toBe('0')
    writeFileSync(harness.flag, '1')
    await until(
      () => contains(dataBytes(stream.frames), [0x61, 0xff, 0x62]) || undefined,
      'raw program output'
    )
    // Sequences are consecutive chunk counters from the first paint.
    const sequences = stream.frames.flatMap((f) => (f.type === 'data' ? [Number(f.sequence)] : []))
    expect(sequences).toEqual(sequences.map((_, index) => index))
    expect(stream.closes).toEqual([])
  })

  // #348 Q36: a pane opened after a relaunch starts empty, and Core repaints only the screen
  // unless asked for history. The output that scrolled off before the viewer came is replayed too.
  test('the first paint carries the scrollback above the screen, not only the screen', async () => {
    const harness = await makeHarness({
      shell: ({ log }) =>
        `i=1; while [ $i -le 300 ]; do printf 'line-%d\\n' $i; i=$((i+1)); done\n: > '${log}.done'\nexec cat`,
    })
    const terminalId = await harness.createTerminal()
    // Printed with no viewer, so all 300 lines are Core's before the stream attaches.
    await until(() => existsSync(`${harness.log}.done`) || undefined, 'the output to finish')
    const stream = harness.openStream(await readGrant(harness, terminalId))
    await until(
      () => text.decode(dataBytes(stream.frames)).includes('line-300') || undefined,
      'first paint'
    )
    expect(text.decode(dataBytes(stream.frames))).toContain('line-1\r\n')
  })

  test('a wrapped shell is seeded with its shell and folder, so a late first viewer gets them', async () => {
    // The wrapped shell reports its state at its first prompt, before any viewer attached. The
    // host seeds what it knows at create, so the first viewer's toolbar has a folder (and blocks)
    // before the first command runs.
    const harness = await makeHarness({
      shellIntegration: {
        launch: ({ shellPath }) => ({ argv: [shellPath], env: {} }),
        keyFor: () => 'k'.repeat(32),
        forget: () => undefined,
      } as never,
    })
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId))
    const first = await until(
      () => stream.frames.find((frame) => frame.type === 'data'),
      'the replayed state'
    )
    expect(first.type === 'data' && first.sequence).toBe('0')
    const replayed = first.type === 'data' ? text.decode(first.bytes) : ''
    expect(replayed).toContain('\x1b]6974;S;other;adea\x07')
    expect(replayed).toContain(`\x1b]6974;P;${WORKTREE_ROOT}\x07\x1b]6974;W;.\x07`)
  })

  // Live Dev View 2026-12-25: a second window on a running Vim lost the first lines of its screen. The
  // state arrived a round trip ahead of Core's repaint, so the pane drew the command input until the
  // repaint turned on the alternate screen, and a repaint written into that smaller grid was cut.
  test('the seeded state waits for the repaint, so a pane never knows the shell without its screen', async () => {
    const harness = await makeHarness({
      shellIntegration: {
        launch: ({ shellPath }) => ({ argv: [shellPath], env: {} }),
        keyFor: () => 'k'.repeat(32),
        forget: () => undefined,
      } as never,
    })
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId))
    const data = () => stream.frames.flatMap((frame) => (frame.type === 'data' ? [frame] : []))
    // Core has not answered the attach yet: nothing is sent ahead of its repaint.
    expect(data()).toEqual([])
    const [state, repaint] = await until(
      () => (data().length > 0 ? data() : undefined),
      'the state and the repaint'
    )
    expect(text.decode(state!.bytes)).toContain('\x1b]6974;S;other;adea\x07')
    expect(text.decode(repaint!.bytes)).toContain('\x1b[2J')
  })

  test('a harness shell still in its start-up shows a new viewer neither a prompt nor a command', async () => {
    const launched = new Set<string>()
    const harness = await makeHarness({
      shellName: 'zsh-login',
      // The start-up files run a program in front, and the wrapper has said nothing yet.
      shell: () => 'bash --norc --noprofile -i; exit 0',
      shellIntegration: {
        launch: ({ terminalId, shellPath }: { terminalId: string; shellPath: string }) => {
          launched.add(terminalId)
          return { argv: [shellPath], env: {} }
        },
        keyFor: () => 'k'.repeat(32),
        forget: () => undefined,
        launched: (terminalId: string) => launched.has(terminalId),
      } as never,
    })
    const spawned = await harness.registration.spawnHarnessTerminal({
      runtimeSessionId,
      worktreeId,
      shell: '/bin/sh',
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    await until(
      () =>
        [...harness.core.host.terminals().values()].some(
          (entry) => entry.foreground?.name === 'bash'
        ) || undefined,
      'the program in front'
    )
    const stream = harness.openStream(await readGrant(harness, spawned.terminalId))
    const first = await until(
      () => stream.frames.find((frame) => frame.type === 'data'),
      'the replayed state'
    )
    const replayed = first.type === 'data' ? text.decode(first.bytes) : ''
    expect(replayed).toContain('\x1b]6974;S;zsh;adea\x07')
    expect(replayed).not.toContain('\x1b]6974;A')
    expect(replayed).not.toContain('\x1b]6974;C')
    expect(
      harness.registration.harnessInFront(spawned.terminalId, spawned.terminalGeneration)
    ).toBe(false)
  })

  test('a harness counts as in front in a shell whose start-up files replaced the wrapped one', async () => {
    const launched = new Set<string>()
    const directory = mkdtempSync(join(tmpdir(), 'adea-replaced-shell-'))
    dataDirs.push(directory)
    const executable = join(directory, 'claude')
    copyFileSync(Bun.which('sleep')!, executable)
    chmodSync(executable, 0o755)
    const harness = await makeHarness({
      shellName: 'zsh-login',
      shell: () => 'sleep 0.6\nexec bash --norc --noprofile -i',
      harnessShellReadyTimeoutMs: 1_200,
      shellIntegration: {
        launch: ({ terminalId, shellPath }: { terminalId: string; shellPath: string }) => {
          launched.add(terminalId)
          return { argv: [shellPath], env: {} }
        },
        keyFor: () => 'k'.repeat(32),
        forget: () => undefined,
        launched: (terminalId: string) => launched.has(terminalId),
      } as never,
    })
    const spawned = await harness.registration.spawnHarnessTerminal({
      runtimeSessionId,
      worktreeId,
      shell: executable,
      args: ['2'],
    })
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    const inFront = () =>
      harness.registration.harnessInFront(spawned.terminalId, spawned.terminalGeneration)
    // The start-up files' own program is not the harness.
    expect(inFront()).toBe(false)
    await until(() => inFront() || undefined, 'the harness in front')
    // The harness ended: the shell has the terminal again.
    await until(() => !inFront() || undefined, 'the shell in front')
  })

  // Live Dev View 2026-12-04: after the app's host restarted, four idle terminals had no command
  // input. The wrapper reports its shell and prompt mode once, at start, and only this host's
  // memory held it. A terminal the wrapper launched is now seeded from Core's record on attach.
  test('a wrapped shell whose first report this host never saw is seeded on attach', async () => {
    const launched = new Set<string>()
    const harness = await makeHarness({
      shellIntegration: {
        // No launch here: the host has nothing in memory for this terminal, as after a restart.
        launch: () => null,
        keyFor: () => 'k'.repeat(32),
        forget: () => undefined,
        launched: (terminalId: string) => launched.has(terminalId),
        promptMode: (terminalId: string) => (terminalId === shellView ? 'shell' : 'adea'),
      } as never,
    })
    const plain = await harness.createTerminal()
    const wrapped = await harness.createTerminal()
    launched.add(wrapped)
    // One opened in the Shell (PS1) view has its own prompt: it is not told it is in the ADEA one.
    const shellView = await harness.createTerminal()
    launched.add(shellView)
    const shellStream = harness.openStream(await readGrant(harness, shellView))
    await until(() => shellStream.frames.find((frame) => frame.type === 'data'), 'its state')
    expect(text.decode(dataBytes(shellStream.frames))).toContain('\x1b]6974;S;other;shell\x07')
    const wrappedStream = harness.openStream(await readGrant(harness, wrapped))
    const first = await until(
      () => wrappedStream.frames.find((frame) => frame.type === 'data'),
      'the seeded state'
    )
    const replayed = first.type === 'data' ? text.decode(first.bytes) : ''
    expect(replayed).toContain('\x1b]6974;S;other;adea\x07')
    expect(replayed).toContain(`\x1b]6974;P;${WORKTREE_ROOT}\x07`)
    // A terminal the wrapper never launched is not claimed to be wrapped.
    const plainStream = harness.openStream(await readGrant(harness, plain))
    await until(() => plainStream.frames.find((frame) => frame.type === 'data'), 'first paint')
    expect(text.decode(dataBytes(plainStream.frames))).not.toContain('\x1b]6974;S;')
  })

  test('a command that ended while no pane read the terminal is not replayed as running', async () => {
    const key = 'k'.repeat(32)
    let clock = Date.now()
    const harness = await makeHarness({
      now: () => clock,
      shell: () => 'echo started\nexec cat',
      shellIntegration: {
        launch: ({ shellPath }) => ({ argv: [shellPath], env: {} }),
        keyFor: () => key,
        forget: () => undefined,
      } as never,
    })
    const terminalId = await harness.createTerminal()
    const replay = async () => {
      const stream = harness.openStream(await readGrant(harness, terminalId))
      await until(() => text.decode(dataBytes(stream.frames)).includes('started'), 'the screen')
      stream.end()
      const first = stream.frames.find((frame) => frame.type === 'data')
      return first?.type === 'data' ? text.decode(first.bytes) : ''
    }
    // `cat` echoes the wrapper's event for a command's start; nothing ever tells its end.
    const writer = harness.openStream(await writeGrant(harness, terminalId))
    const live = harness.openStream(await readGrant(harness, terminalId))
    await until(() => dataBytes(live.frames).byteLength > 0, 'the stream')
    writer.send({
      type: 'input',
      generation: 1,
      sequence: '0',
      bytes: encoder.encode(`\x1b]6973;${key};1;C;make\x07\r`),
    } as never)
    await until(() => text.decode(dataBytes(live.frames)).includes('6974;C;make'), 'the command')
    live.end()
    await until(
      () => [...harness.core.host.terminals().values()].some((entry) => entry.foreground),
      'Core to report the process in front'
    )
    // It only just started, and Core may not have seen its program yet: still running.
    expect(await replay()).toContain('\x1b]6974;C;make\x07')
    clock += 5_000
    const later = await replay()
    expect(later).not.toContain('6974;C;')
    expect(later).toContain('\x1b]6974;A;\x07')
  })

  test('a reader resuming from a cursor is told to restart from the first paint', async () => {
    const harness = await makeHarness()
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId, '41'))
    await until(() => stream.closes.length > 0 || undefined, 'the stream to close')
    // Core repaints the screen; it cannot replay from a cursor, and says so.
    expect(stream.frames).toEqual([
      { type: 'resync', reason: 'checkpoint_required', checkpointSequence: '0' },
    ])
    expect(stream.closes[0]).toContain('backpressure')
    // Restarting from the first paint works.
    const restarted = harness.openStream(await readGrant(harness, terminalId))
    await until(() => restarted.frames.some((f) => f.type === 'data') || undefined, 'first paint')
  })

  // Terminal output is paced by credit (docs/specs/dev-runtime.md, "Output and replay"): Core sends
  // at most the read window, and resumes only as the renderer acknowledges what it took.
  test('a stalled terminal viewer is paced: Core sends its read window and nothing more until acknowledged', async () => {
    const harness = await makeHarness({ shell: () => 'exec yes' })
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId))
    const delivered = () => dataBytes(stream.frames).byteLength
    const lastSequence = () =>
      stream.frames.filter((frame) => frame.type === 'data').at(-1)?.sequence as string
    expect(READ_WINDOW_BYTES).toBeGreaterThanOrEqual(1024 * 1024)
    await until(() => (delivered() >= READ_WINDOW_BYTES ? true : undefined), 'the read window')
    await Bun.sleep(400)
    // Exactly the window: Core's initial window, then the rest granted when the viewer attached.
    expect(CORE_INITIAL_WINDOW_BYTES).toBeLessThan(READ_WINDOW_BYTES)
    expect(delivered()).toBe(READ_WINDOW_BYTES)
    // The renderer takes what it was sent and acknowledges it: Core sends that much more, then stops.
    stream.send({
      type: 'ack',
      throughSequence: lastSequence(),
      availableCreditBytes: delivered(),
    })
    await until(
      () => (delivered() >= 2 * READ_WINDOW_BYTES ? true : undefined),
      'the acknowledged window'
    )
    await Bun.sleep(400)
    expect(delivered()).toBe(2 * READ_WINDOW_BYTES)
    expect(stream.closes).toEqual([])
  })

  // The same output through the path the desktop renderer uses: relay, multiplexed event stream and
  // the page's acknowledgements. Twelve MiB is more than the event stream's bound.
  test('a terminal viewer that keeps acknowledging keeps flowing, and its event stream is never closed by the bound', async () => {
    const harness = await makeHarness({ shell: () => 'exec yes' })
    const terminalId = await harness.createTerminal()
    const wire = await relayedRead(harness, terminalId, { reads: true })
    await until(
      () => (wire.received() >= 12 * 1024 * 1024 ? true : undefined),
      'twelve MiB of output',
      20_000
    )
    expect(wire.gateway.isListening(FILE_STREAM_RELAY_EVENT, harness.identity.channelId)).toBe(true)
    expect(wire.closes()).toEqual([])
    await wire.stop()
  }, 40_000)

  test('a terminal viewer that stops reading holds about its window in the event stream, well under the bound', async () => {
    const harness = await makeHarness({ shell: () => 'exec yes' })
    const terminalId = await harness.createTerminal()
    const wire = await relayedRead(harness, terminalId, { reads: false })
    const queued = () => wire.gateway.queuedBytes(harness.identity.channelId)
    await until(
      () => (queued() >= READ_WINDOW_BYTES ? true : undefined),
      'the window to queue',
      10_000
    )
    await Bun.sleep(400)
    const held = queued()
    // The window counts output bytes. As base64 events, with a frame of framing per chunk, the same
    // output is about 2.3 MB here: one stalled viewer stays far below the 8 MiB event bound.
    expect(held).toBeGreaterThan(READ_WINDOW_BYTES)
    expect(held).toBeLessThan(8 * 1024 * 1024)
    await Bun.sleep(400)
    expect(queued()).toBe(held)
    expect(wire.gateway.isListening(FILE_STREAM_RELAY_EVENT, harness.identity.channelId)).toBe(true)
    await wire.stop()
  }, 40_000)

  // Each line is an OSC 6974 sequence the shell-event filter removes (it carries no verified key),
  // followed by "ok". The renderer is sent only the "ok"s, so the window must count only those.
  test('output the shell-event filter drops is credited at once, so the window counts only what is sent', async () => {
    const junk = 'x'.repeat(80)
    const harness = await makeHarness({
      shell: () => `exec yes "$(printf '\\033]6974;P;${junk}\\007ok')"`,
    })
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId))
    const sent = () => dataBytes(stream.frames).byteLength
    // The window is full once what is sent is within a held sequence (at most 4 KiB) of it.
    await until(
      () => (sent() >= READ_WINDOW_BYTES - 4096 ? true : undefined),
      'the window of sent output',
      20_000
    )
    await Bun.sleep(400)
    const sentWhileStalled = sent()
    // Without the credit for dropped output, the window would be used up after about 1 MiB of
    // program output, which is roughly 11,000 lines: far less than the window of sent bytes.
    expect(sentWhileStalled).toBeGreaterThanOrEqual(READ_WINDOW_BYTES - 4096)
    expect(sentWhileStalled).toBeLessThanOrEqual(READ_WINDOW_BYTES)
    await Bun.sleep(300)
    expect(sent()).toBe(sentWhileStalled)
  }, 40_000)

  // The shell-state frame sent at attach is the host's own report, not Core's output: acknowledging it
  // must return no credit, so Core's window still counts the program's output alone.
  test('the shell-state frame sent at attach earns no credit: the window counts the program output alone', async () => {
    const harness = await makeHarness({
      shell: () => 'exec yes',
      shellIntegration: {
        launch: ({ shellPath }: { shellPath: string }) => ({ argv: [shellPath], env: {} }),
        keyFor: () => 'k'.repeat(32),
        forget: () => undefined,
      } as never,
    })
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId))
    await until(
      () => stream.frames.some((frame) => frame.type === 'data') || undefined,
      'the shell state'
    )
    const shellState = stream.frames.find((frame) => frame.type === 'data')!
    const shellStateBytes = shellState.type === 'data' ? shellState.bytes.byteLength : 0
    expect(shellStateBytes).toBeGreaterThan(0)
    const program = () => dataBytes(stream.frames).byteLength - shellStateBytes
    await until(() => (program() >= READ_WINDOW_BYTES ? true : undefined), 'the program window')
    await Bun.sleep(400)
    expect(program()).toBe(READ_WINDOW_BYTES)
    // The renderer acknowledges the shell state alone: that returns no credit, so Core stays stalled.
    const shellSequence = shellState.type === 'data' ? shellState.sequence : '0'
    stream.send({
      type: 'ack',
      throughSequence: shellSequence,
      availableCreditBytes: shellStateBytes,
    })
    await Bun.sleep(400)
    expect(program()).toBe(READ_WINDOW_BYTES)
    // Then the program output it was sent: Core sends exactly that much more.
    const data = stream.frames.filter((frame) => frame.type === 'data')
    stream.send({
      type: 'ack',
      throughSequence: data.at(-1)?.sequence as string,
      availableCreditBytes: program(),
    })
    await until(
      () => (program() >= 2 * READ_WINDOW_BYTES ? true : undefined),
      'the acknowledged window'
    )
    await Bun.sleep(400)
    expect(program()).toBe(2 * READ_WINDOW_BYTES)
  })

  // An acknowledgement returns at most what was sent (the relay checks no byte count), and a count that
  // is not a whole non-negative number closes the stream.
  test('an acknowledgement returns at most what was sent, and a malformed one closes the stream', async () => {
    const harness = await makeHarness({ shell: () => 'exec yes' })
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId))
    const delivered = () => dataBytes(stream.frames).byteLength
    const lastSequence = () =>
      stream.frames.filter((frame) => frame.type === 'data').at(-1)?.sequence as string
    await until(() => (delivered() >= READ_WINDOW_BYTES ? true : undefined), 'the read window')
    await Bun.sleep(300)
    stream.send({
      type: 'ack',
      throughSequence: lastSequence(),
      availableCreditBytes: 64 * 1024 * 1024,
    })
    await until(
      () => (delivered() >= 2 * READ_WINDOW_BYTES ? true : undefined),
      'the acknowledged window'
    )
    await Bun.sleep(400)
    expect(delivered()).toBe(2 * READ_WINDOW_BYTES)
    expect(stream.closes).toEqual([])
    stream.send({ type: 'ack', throughSequence: lastSequence(), availableCreditBytes: -1 })
    expect(stream.closes).toHaveLength(1)
    expect(stream.closes[0]).toContain('incompatible')
  })

  test('read heartbeat reports the output chunk cursor and stops with the registration', async () => {
    let tick: (() => void) | undefined
    let stopped = false
    let scheduledInterval = 0
    const fixedNow = Date.parse('2026-09-27T15:30:00.000Z')
    const harness = await makeHarness({
      now: () => fixedNow,
      scheduleHeartbeat: (callback, intervalMs) => {
        tick = callback
        scheduledInterval = intervalMs
        return () => {
          stopped = true
        }
      },
    })
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId))
    await until(() => tick, 'the heartbeat to be scheduled')
    expect(scheduledInterval).toBe(TERMINAL_LIMITS.heartbeatIntervalMs)
    await until(() => stream.frames.some((f) => f.type === 'data') || undefined, 'first paint')
    const chunks = stream.frames.filter((f) => f.type === 'data').length
    tick!()
    expect(stream.frames.filter((f) => f.type === 'heartbeat')).toEqual([
      {
        type: 'heartbeat',
        observedAt: '2026-09-27T15:30:00.000Z',
        throughSequence: String(chunks - 1),
      },
    ])
    harness.registration.dispose()
    expect(stopped).toBe(true)
    const frameCount = stream.frames.length
    tick!()
    expect(stream.frames).toHaveLength(frameCount)
  })

  test('a terminal Core gave a fresh process bumps its generation and retires old streams', async () => {
    const key = 'k'.repeat(32)
    let tick: (() => void) | undefined
    const harness = await makeHarness({
      scheduleHeartbeat: (callback) => {
        tick = callback
        return () => undefined
      },
      shellIntegration: {
        launch: ({ shellPath }) => ({ argv: [shellPath], env: {} }),
        keyFor: () => key,
        forget: () => undefined,
      } as never,
    })
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId))
    // The old shell had a command running and another folder.
    const writer = harness.openStream(await writeGrant(harness, terminalId))
    writer.send({
      type: 'input',
      generation: 1,
      sequence: '0',
      bytes: encoder.encode(`\x1b]6973;${key};1;P;/usr\x07\x1b]6973;${key};2;C;make\x07\r`),
    } as never)
    await until(() => text.decode(dataBytes(stream.frames)).includes('6974;C;make'), 'the command')
    // A write grant minted for generation 1, not yet opened.
    const staleWriteGrant = await writeGrant(harness, terminalId)
    await until(() => tick, 'the heartbeat to be scheduled')
    const name = terminalId.replaceAll('-', '')
    const before = [...harness.core.host.terminals().values()].find((e) => e.name === name)!
    // The program dies from outside; the kept terminal gets a fresh shell.
    process.kill(before.pid!, 'SIGKILL')
    await until(() => {
      const entry = [...harness.core.host.terminals().values()].find((e) => e.name === name)
      return (entry?.state === 'live' && entry.pid != null && entry.pid !== before.pid) || undefined
    }, 'Core to replace the program')
    const generation = await (async () => {
      const deadline = Date.now() + 5_000
      for (;;) {
        const listed = await harness.execute('dev.terminal.list', { worktreeId })
        if (!listed.ok) throw new Error('list failed')
        const value = (listed.value as { items: Array<{ generation: number }> }).items[0]!
          .generation
        if (value !== 1 || Date.now() > deadline) return value
        await Bun.sleep(10)
      }
    })()
    expect(generation).toBe(2)
    // Core ended the old process's stream, and the old generation's grants are refused.
    await until(() => stream.closes.length > 0 || undefined, 'the old stream to end')
    void tick
    const staleWrite = harness.openStream(staleWriteGrant)
    expect(staleWrite.closes.join(' ')).toContain('stale_generation')
    // The new shell is at its start: the old one's command and folder are not told as its own.
    const reply = await harness.execute(
      'dev.terminal.attach',
      { terminalId, expectedGeneration: 2, direction: 'read', fromSequence: '0' },
      { resource: { kind: 'terminal', id: terminalId, generation: 2 } }
    )
    if (!reply.ok) throw new Error(JSON.stringify(reply.error))
    const fresh = harness.openStream(reply.value)
    const first = await until(
      () => fresh.frames.find((frame) => frame.type === 'data'),
      'the new state'
    )
    const replayed = first.type === 'data' ? text.decode(first.bytes) : ''
    expect(replayed).toContain(`\x1b]6974;S;other;adea\x07\x1b]6974;P;${WORKTREE_ROOT}\x07`)
    expect(replayed).not.toContain('6974;C;')
  })

  // A shell's start-up files and agent TUIs ask at once; the pane attaches a little later.
  test('a program that asks for the background before a pane attaches is told the theme’s', async () => {
    setTerminalAppearance('light', { background: '#fafafa' })
    try {
      const harness = await makeHarness({
        shell: ({ log }) =>
          `stty raw -echo\nsleep 0.2\nprintf '\\033]11;?\\033\\\\'\n` +
          `dd bs=64 count=1 2>/dev/null | tr -d '\\033' > ${log}.part\nmv ${log}.part ${log}\nexec cat`,
      })
      const terminalId = await harness.createTerminal()
      await until(() => existsSync(harness.log), 'the answer')
      expect(readFileSync(harness.log, 'utf8')).toContain('rgb:fafa/fafa/fafa')
      // The pane that attaches takes the terminal over at its own size.
      const stream = harness.openStream(await readGrant(harness, terminalId))
      await until(() => dataBytes(stream.frames).byteLength > 0, 'the stream')
    } finally {
      resetTerminalAppearance()
    }
  })

  test('a terminal found in Core after an app restart is adopted by its own scope only', async () => {
    const harness = await makeHarness()
    const terminalId = await harness.createTerminal()
    // A new app run: a fresh host on the same core, with nothing in memory.
    const restarted = harness.core.openAnotherHost()
    await restarted.ready
    const same = createTerminalBackend({ core: restarted, scope })
    const adopted = same.list()
    expect(adopted.map((entry) => entry.terminalId)).toEqual([terminalId])
    expect(adopted[0]).toMatchObject({
      runtimeSessionId,
      worktreeId,
      generation: 1,
      scope,
    })
    // Another workspace on the same machine never sees or reaches it.
    const foreign = createTerminalBackend({ core: restarted, scope: otherScope })
    expect(foreign.list()).toEqual([])
    expect(foreign.get(terminalId)).toBeUndefined()
    await expect(foreign.kill(terminalId)).rejects.toMatchObject({ kind: 'not_found' })
  })

  test('a program Core replaced while Adea was closed is a new generation on return', async () => {
    const harness = await makeHarness()
    const terminalId = await harness.createTerminal()
    const name = terminalId.replaceAll('-', '')
    const find = (host: CoreHost) => [...host.terminals().values()].find((e) => e.name === name)
    // The pid label is written asynchronously after create; wait for it.
    await until(() => find(harness.core.host)?.labels['adea.pid'] || undefined, 'the pid label')
    const before = find(harness.core.host)!.pid!
    // Adea goes away entirely; while it is gone the program dies and Core
    // gives the kept terminal a fresh shell.
    harness.registration.dispose()
    harness.core.host.close()
    const away = harness.core.openAnotherHost()
    await away.ready
    process.kill(before, 'SIGKILL')
    await until(() => {
      const entry = find(away)
      return (entry?.state === 'live' && entry.pid != null && entry.pid !== before) || undefined
    }, 'Core to replace the program')
    // A restarted Adea adopts it and does not call the new shell the old program.
    const returned = harness.core.openAnotherHost()
    await returned.ready
    const backend = createTerminalBackend({ core: returned, scope })
    expect(backend.get(terminalId)?.generation).toBe(2)
  })

  test('a program that reports its state over OSC 7501 is observed, and a plain program reports nothing', async () => {
    const harness = await makeHarness({
      shell: ({ flag }) =>
        `while [ ! -e '${flag}' ]; do sleep 0.05; done\n` +
        `printf '\\033]7501;state=working:app=probe\\007'\n` +
        `sleep 0.3\n` +
        `printf '\\033]7501;state=blocked:kind=permission:app=claude:msg=QXBwcm92ZSBtZXJnZSBvZiAhODE=\\007'\n` +
        `sleep 30`,
    })
    const backend = createTerminalBackend({ core: harness.core.host, scope })
    const seen: Array<{ terminalId: string; generation: number; state: string; kind?: string }> = []
    backend.onStatus((notice) =>
      seen.push({
        terminalId: notice.terminalId,
        generation: notice.generation,
        state: notice.status.state,
        ...(notice.status.kind ? { kind: notice.status.kind } : {}),
      })
    )
    const terminalId = await harness.createTerminal()
    // Nothing has been reported yet: nothing is observed, whatever the screen says.
    await Bun.sleep(300)
    expect(seen).toEqual([])
    writeFileSync(harness.flag, '1')
    await until(() => seen.some((entry) => entry.state === 'blocked') || undefined, 'the report')
    expect(
      seen.map((entry) => [entry.terminalId, entry.generation, entry.state, entry.kind])
    ).toEqual([
      [terminalId, 1, 'working', undefined],
      [terminalId, 1, 'blocked', 'permission'],
    ])
    // The terminal's record carries the program's own words (base64 on the wire) and name, for
    // Home's Needs you.
    const listed = (await harness.execute('dev.terminal.list', { worktreeId })) as {
      value: { items: Array<{ id: string; agentStatus?: unknown }> }
    }
    expect(devOperationDecoders['dev.terminal.list'].reply(listed).ok).toBe(true)
    expect(listed.value.items.find((item) => item.id === terminalId)?.agentStatus).toEqual({
      state: 'blocked',
      kind: 'permission',
      message: 'Approve merge of !81',
      app: 'claude',
    })
  })

  test('a terminal operation while Core is unavailable fails typed', async () => {
    const harness = await makeHarness()
    const terminalId = await harness.createTerminal()
    harness.core.host.close()
    const created = await harness.execute('dev.terminal.create', {
      runtimeSessionId,
      worktreeId,
      cols: 80,
      rows: 24,
    })
    expect(created).toMatchObject({ ok: false, error: { code: 'unavailable' } })
    const stream = harness.openStream(await readGrant(harness, terminalId))
    await until(() => stream.closes.length > 0 || undefined, 'the attach to fail')
    expect(stream.frames.at(-1)).toMatchObject({ type: 'error' })
  })

  test('two writers never write at once: a displaced pane answers nothing until the person types', async () => {
    const harness = await makeHarness({ shell: RECORD_INPUT })
    const terminalId = await harness.createTerminal()
    await until(() => existsSync(harness.log), 'the recording shell')
    const first = await writeGrant(harness, terminalId)
    const second = await writeGrant(harness, terminalId)
    const streamA = harness.openStream(first)
    const streamB = harness.openStream(second)
    // B's grant admitted the newer fence the moment it opened: A's own replies are inert.
    streamA.send({ type: 'input', sequence: '1', generation: 1, bytes: encoder.encode('\x1b[I') })
    streamA.send({
      type: 'input',
      sequence: '2',
      generation: 1,
      bytes: encoder.encode('\x1b[12;40R\x1b]11;rgb:0000/0000/0000\x07'),
    })
    streamB.send({ type: 'input', sequence: '1', generation: 1, bytes: encoder.encode('from-b\n') })
    await until(
      () => readFileSync(harness.log, 'utf8').includes('from-b') || undefined,
      'the owner write'
    )
    await Bun.sleep(100)
    expect(readFileSync(harness.log, 'utf8')).toBe('from-b\n')
    // The person types in A: A takes the terminal back, and B's own reply is now the inert one.
    streamA.send({ type: 'input', sequence: '3', generation: 1, bytes: encoder.encode('from-a\n') })
    streamB.send({ type: 'input', sequence: '2', generation: 1, bytes: encoder.encode('\x1b[O') })
    await until(
      () => readFileSync(harness.log, 'utf8').includes('from-a') || undefined,
      'the typed write'
    )
    await Bun.sleep(100)
    expect(readFileSync(harness.log, 'utf8')).toBe('from-b\nfrom-a\n')
    expect(streamA.closes).toEqual([])
    expect(streamB.closes).toEqual([])
    expect(
      harness.lines.some((line) => line.includes('input owner taken back from another pane'))
    ).toBe(true)
  })

  // Omarchy device re-run (Dec 18, after !1823): after a pop-out window closed, a paste into the
  // main window's agent never reached the terminal and Chat's send read "Not sent", and the app
  // log said nothing. The pop-out's input stream was still open on the host (its window's close
  // never ended it), so it still owned the terminal, and the main window's writer only took the
  // terminal back once nobody held it. The person typing or pasting takes it back now.
  test('a pop-out whose stream was never closed does not keep the main window from typing', async () => {
    const harness = await makeHarness({ shell: RECORD_INPUT })
    const terminalId = await harness.createTerminal()
    await until(() => existsSync(harness.log), 'the recording shell')
    const main = harness.openStream(await writeGrant(harness, terminalId))
    const popOut = harness.openStream(await writeGrant(harness, terminalId))
    popOut.send({ type: 'input', sequence: '1', generation: 1, bytes: encoder.encode('popped\n') })
    await until(
      () => readFileSync(harness.log, 'utf8').includes('popped') || undefined,
      'the pop-out write'
    )
    // The pop-out's window is gone but its stream never ended. A bracketed paste in the main
    // window, then Chat's send through the same pane (typed text, then Enter on its own).
    main.send({
      type: 'input',
      sequence: '1',
      generation: 1,
      bytes: encoder.encode('\x1b[200~pasted\x1b[201~\n'),
    })
    main.send({ type: 'input', sequence: '2', generation: 1, bytes: encoder.encode('from chat') })
    main.send({ type: 'input', sequence: '3', generation: 1, bytes: encoder.encode('\r') })
    await until(
      () => readFileSync(harness.log, 'utf8').includes('from chat') || undefined,
      'the main window write'
    )
    expect(readFileSync(harness.log, 'utf8')).toContain('popped\n')
    expect(readFileSync(harness.log, 'utf8')).toContain('pasted')
    expect(main.closes).toEqual([])
    const ownership = harness.lines.filter((line) => line.startsWith('dev terminal: input'))
    expect(ownership.filter((line) => line.includes('input owner claimed'))).toHaveLength(2)
    expect(ownership.some((line) => line.includes('taken back from another pane'))).toBe(true)
  })

  // Omarchy device re-run (Dec 18, after !1821): the main window's terminal still could not type
  // after a pop-out closed. While the pop-out owned the input, the main window's pane wrote on its
  // own (a focus report as the pop-out took focus, an answer to the program's cursor query), and
  // that write ended its stream: the client takes a stale_generation close as final, so nothing
  // the main window typed afterwards, nor Chat's send, reached the program until a reload.
  test('a writer that writes while displaced keeps its stream and types again once the owner closes', async () => {
    const harness = await makeHarness({ shell: RECORD_INPUT })
    const terminalId = await harness.createTerminal()
    await until(() => existsSync(harness.log), 'the recording shell')
    const main = harness.openStream(await writeGrant(harness, terminalId))
    const popOut = harness.openStream(await writeGrant(harness, terminalId))
    // The main window's focus-out report while the pop-out owns the input: dropped.
    main.send({ type: 'input', sequence: '1', generation: 1, bytes: encoder.encode('\x1b[O') })
    popOut.send({ type: 'input', sequence: '1', generation: 1, bytes: encoder.encode('popped\n') })
    await until(
      () => readFileSync(harness.log, 'utf8').includes('popped') || undefined,
      'the pop-out write'
    )
    expect(main.closes).toEqual([])
    popOut.end()
    main.send({ type: 'input', sequence: '4', generation: 1, bytes: encoder.encode('main\n') })
    await until(
      () => readFileSync(harness.log, 'utf8').includes('main') || undefined,
      'the main window write'
    )
    expect(readFileSync(harness.log, 'utf8')).toBe('popped\nmain\n')
    expect(main.closes).toEqual([])
  })

  // Omarchy device run (Dec 18): a session popped out and its window closed; the main window's
  // terminal then refused every keystroke and Chat's "The terminal did not take the message."
  // The pop-out's writer had taken the input and let go of it as it closed, and the main window's
  // writer was ended on its next keystroke instead of owning the terminal again.
  test('a writer displaced by one that has since closed owns the terminal again', async () => {
    const harness = await makeHarness({ shell: RECORD_INPUT })
    const terminalId = await harness.createTerminal()
    await until(() => existsSync(harness.log), 'the recording shell')
    const main = harness.openStream(await writeGrant(harness, terminalId))
    const popOut = harness.openStream(await writeGrant(harness, terminalId))
    popOut.send({ type: 'input', sequence: '1', generation: 1, bytes: encoder.encode('popped\n') })
    await until(
      () => readFileSync(harness.log, 'utf8').includes('popped') || undefined,
      'the pop-out write'
    )
    popOut.end()
    main.send({ type: 'input', sequence: '1', generation: 1, bytes: encoder.encode('main\n') })
    await until(
      () => readFileSync(harness.log, 'utf8').includes('main') || undefined,
      'the main window write'
    )
    expect(readFileSync(harness.log, 'utf8')).toBe('popped\nmain\n')
    expect(main.closes).toEqual([])
    // What a device run reads in the app log: the pop-out let go, the main window took it back.
    expect(harness.lines.some((line) => line.includes('released the terminal'))).toBe(true)
    expect(harness.lines.some((line) => line.includes('input owner reclaimed'))).toBe(true)
  })

  test("only a terminal's own reports count as a pane answering its program", () => {
    for (const reply of [
      '\x1b[I',
      '\x1b[O',
      '\x1b[12;40R',
      '\x1b[?62;22c',
      '\x1b[>1;10;0c',
      '\x1b[0n',
    ])
      expect(isTerminalReply(encoder.encode(reply))).toBe(true)
    expect(isTerminalReply(encoder.encode('\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\\x1b[I'))).toBe(true)
    for (const typed of [
      'a',
      '\r',
      'pasted',
      '\x1b[200~x\x1b[201~',
      '\x1b[A',
      '\x1b[<0;10;5M',
      '\x03',
    ])
      expect(isTerminalReply(encoder.encode(typed))).toBe(false)
  })

  test('write grants carry generation-stamped input to the program', async () => {
    const harness = await makeHarness({ shell: RECORD_INPUT })
    const terminalId = await harness.createTerminal()
    await until(() => existsSync(harness.log), 'the recording shell')
    const grant = await writeGrant(harness, terminalId)
    expect(grant.direction).toBe('write')
    const stream = harness.openStream(grant)
    const payload = encoder.encode('cargo test\n')
    stream.send({ type: 'input', sequence: '1', generation: 1, bytes: payload })
    await until(
      () => readFileSync(harness.log, 'utf8') === 'cargo test\n' || undefined,
      'the program to receive the input'
    )
    // A stale-generation input frame is inert and closes the stream.
    stream.send({ type: 'input', sequence: '2', generation: 99, bytes: payload })
    await Bun.sleep(100)
    expect(readFileSync(harness.log, 'utf8')).toBe('cargo test\n')
    expect(stream.closes.join(' ')).toContain('stale_generation')
  })

  test('every submitted line of text is told with its terminal; typing never submitted is not', async () => {
    const active: [string, string][] = []
    const harness = await makeHarness({
      shell: RECORD_INPUT,
      onSessionInput: (id, terminal) => active.push([id, terminal]),
    })
    const terminalId = await harness.createTerminal()
    await until(() => existsSync(harness.log), 'the recording shell')
    const stream = harness.openStream(await writeGrant(harness, terminalId))
    stream.send({ type: 'input', sequence: '1', generation: 1, bytes: encoder.encode('ls -l') })
    await until(
      () => readFileSync(harness.log, 'utf8') === 'ls -l' || undefined,
      'the typed keys to arrive'
    )
    expect(active).toEqual([])
    stream.send({ type: 'input', sequence: '2', generation: 1, bytes: encoder.encode('\r') })
    // Enter alone, and Enter after an arrow key (a TUI menu), submit no text.
    stream.send({ type: 'input', sequence: '3', generation: 1, bytes: encoder.encode('\r') })
    stream.send({ type: 'input', sequence: '4', generation: 1, bytes: encoder.encode('\x1b[B\r') })
    stream.send({ type: 'input', sequence: '5', generation: 1, bytes: encoder.encode('pwd\r') })
    await until(
      () => readFileSync(harness.log, 'utf8') === 'ls -l\r\r\x1b[B\rpwd\r' || undefined,
      'the submitted lines to arrive'
    )
    // What runs in the terminal decides whether a line was a prompt, so each one is told.
    expect(active).toEqual([
      [runtimeSessionId, terminalId],
      [runtimeSessionId, terminalId],
    ])
  })

  test('terminal search reads the screen and scrollback Core keeps', async () => {
    const harness = await makeHarness({ shell: () => `printf 'needle-in-scrollback\\n'\nexec cat` })
    const terminalId = await harness.createTerminal()
    const deadline = Date.now() + 5_000
    for (;;) {
      const reply = await harness.execute('dev.terminal.search', {
        terminalId,
        expectedGeneration: 1,
        query: 'needle-in-scrollback',
      })
      if (reply.ok && (reply.value as { items: unknown[] }).items.length > 0) {
        const match = (reply.value as { items: Array<{ preview: string }> }).items[0]!
        expect(match.preview).toContain('needle-in-scrollback')
        return
      }
      if (Date.now() > deadline) throw new Error('search never found the program output')
      await Bun.sleep(20)
    }
  })

  test('path completion lists the terminal directory, and a wrong binding is refused', async () => {
    const harness = await makeHarness()
    writeFileSync(join(WORKTREE_ROOT, 'path-complete-me.txt'), '')
    mkdirSync(join(WORKTREE_ROOT, 'path-complete-dir'), { recursive: true })
    const terminalId = await harness.createTerminal()
    const reply = await harness.execute('dev.terminal.pathComplete', {
      terminalId,
      expectedGeneration: 1,
      prefix: 'path-complete',
    })
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    devOperationDecoders['dev.terminal.pathComplete'].reply(reply)
    expect((reply.value as { items: unknown[] }).items).toEqual([
      { value: 'path-complete-dir/', directory: true },
      { value: 'path-complete-me.txt', directory: false },
    ])
    const unknown = await harness.execute('dev.terminal.pathComplete', {
      terminalId: randomUUID(),
      expectedGeneration: 1,
      prefix: '',
    })
    expect(unknown.ok).toBe(false)
  })

  // After an app restart nothing has reported the folder the shell went to before it.
  test('path completion lists the folder the shell is in when this host never saw it move', async () => {
    const folder = join(WORKTREE_ROOT, 'moved-to')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'inside.txt'), '')
    const harness = await makeHarness({ shell: () => 'cd moved-to\nexec cat' })
    const terminalId = await harness.createTerminal()
    await until(
      () =>
        [...harness.core.host.terminals().values()].some((entry) =>
          entry.foreground?.cwd?.endsWith('moved-to')
        ),
      'Core to report the folder'
    )
    const reply = await harness.execute('dev.terminal.pathComplete', {
      terminalId,
      expectedGeneration: 1,
      prefix: 'ins',
    })
    expect(reply.ok && (reply.value as { items: unknown[] }).items).toEqual([
      { value: 'inside.txt', directory: false },
    ])
  })
})
