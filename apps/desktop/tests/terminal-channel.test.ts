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
import { registerTerminalRuntime } from '../shell/src/dev-runtime/terminal/register'
import type { CoreHost } from '../shell/src/herdr-core'
import { createTerminalBackend } from '../shell/src/dev-runtime/terminal/core-terminals'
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
    onSessionInput?: (runtimeSessionId: string, terminalId: string) => void
    /** The shell wrapper; none by default, so terminals run the script bare. */
    shellIntegration?: Parameters<typeof registerTerminalRuntime>[0]['shellIntegration']
    /** Which runtime sessions are Dev sessions; none unless given. */
    resolveSessionGeneration?: (runtimeSessionId: string) => number | undefined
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
    'shell.sh',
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

  const registration = registerTerminalRuntime({
    authority,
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
    }
  }

  return {
    authority,
    registration,
    core,
    flag,
    log,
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
      } as never,
    })
    const plain = await harness.createTerminal()
    const wrapped = await harness.createTerminal()
    launched.add(wrapped)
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
    let tick: (() => void) | undefined
    const harness = await makeHarness({
      scheduleHeartbeat: (callback) => {
        tick = callback
        return () => undefined
      },
    })
    const terminalId = await harness.createTerminal()
    const stream = harness.openStream(await readGrant(harness, terminalId))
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
        `printf '\\033]7501;state=blocked:kind=permission\\007'\n` +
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

  test('two concurrent writers cannot both write: the displaced fence is inert', async () => {
    const harness = await makeHarness({ shell: RECORD_INPUT })
    const terminalId = await harness.createTerminal()
    await until(() => existsSync(harness.log), 'the recording shell')
    const first = await writeGrant(harness, terminalId)
    const second = await writeGrant(harness, terminalId)
    const streamA = harness.openStream(first)
    const streamB = harness.openStream(second)
    // B's grant admitted the newer fence the moment it opened: A is inert.
    streamA.send({ type: 'input', sequence: '1', generation: 1, bytes: encoder.encode('from-a\n') })
    streamB.send({ type: 'input', sequence: '1', generation: 1, bytes: encoder.encode('from-b\n') })
    await until(
      () => readFileSync(harness.log, 'utf8').includes('from-b') || undefined,
      'the owner write'
    )
    await Bun.sleep(100)
    expect(readFileSync(harness.log, 'utf8')).toBe('from-b\n')
    expect(streamA.closes.join(' ')).toContain('stale_generation')
    expect(streamB.closes).toEqual([])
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
})
