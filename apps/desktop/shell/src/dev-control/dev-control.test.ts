import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildDevShimScript,
  callDevControl,
  classifyPullChanges,
  createDevControlHandlers,
  createDevControlUiBridge,
  devControlSocketPath,
  ensureDevControlShim,
  parseControlRequest,
  pullAndPrepareDevWorktree,
  readDevLogTail,
  resolveDevControlSocketPath,
  serveDevControl,
  waitForDevControlReady,
  type DevControlServer,
} from './index'
import { runDevControlCli } from '../cli/dev-control'
import { dispatchDevMcpTool } from '../cli/dev-mcp'

const tempDirs: string[] = []
const servers: DevControlServer[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-dev-ctl-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('dev-control protocol', () => {
  test('resolves socket paths and falls back when sun_path exceeds OS limits', () => {
    expect(devControlSocketPath('/tmp/adea', 'darwin')).toBe('/tmp/adea/dev-control.sock')
    const longDir = `/tmp/${'a'.repeat(120)}`
    const hashed = devControlSocketPath(longDir, 'darwin', '/tmp')
    expect(Buffer.byteLength(hashed)).toBeLessThanOrEqual(104)
    expect(hashed.endsWith('.sock')).toBe(true)
    expect(devControlSocketPath('C:\\Users\\dev\\Adea', 'win32')).toStartWith(
      '\\\\.\\pipe\\adea-dev-control-'
    )
  })

  test('prefers explicit env var in resolveDevControlSocketPath', () => {
    expect(
      resolveDevControlSocketPath(
        { ADEA_DEV_CONTROL_SOCKET: '/tmp/custom.sock' },
        'darwin',
        '/Users/test'
      )
    ).toBe('/tmp/custom.sock')
    expect(resolveDevControlSocketPath({}, 'darwin', '/Users/test')).toBe(
      '/Users/test/Library/Application Support/Adea Live/dev-control.sock'
    )
  })

  test('validates JSON-RPC control requests', () => {
    expect(parseControlRequest('not-json')).toEqual({
      code: 'invalid_json',
      message: 'Request must be valid JSON.',
    })
    expect(parseControlRequest(JSON.stringify({ id: '1', method: 'dev.status' }))).toEqual({
      id: '1',
      method: 'dev.status',
    })
    expect(
      parseControlRequest(JSON.stringify({ id: '1', method: 'dev.status', params: [] }))
    ).toEqual({
      code: 'invalid_params',
      message: 'Request params must be an object.',
    })
  })
})

describe('classifyPullChanges & pullAndPrepareDevWorktree', () => {
  test('picks the lightest safe restart based on changed files', () => {
    expect(classifyPullChanges([])).toEqual({ restartKind: 'none', needsDepsRebuild: false })
    expect(classifyPullChanges(['apps/web/src/routes/index.tsx'])).toEqual({
      restartKind: 'reload',
      needsDepsRebuild: false,
    })
    expect(classifyPullChanges(['packages/ui/src/button.tsx'])).toEqual({
      restartKind: 'reload',
      needsDepsRebuild: true,
    })
    expect(classifyPullChanges(['apps/desktop/shell/src/bun/index.ts'])).toEqual({
      restartKind: 'shell',
      needsDepsRebuild: false,
    })
    expect(classifyPullChanges(['packages/types/src/dev-runtime.ts'])).toEqual({
      restartKind: 'shell',
      needsDepsRebuild: true,
    })
    expect(classifyPullChanges(['bun.lock', 'apps/web/src/app.tsx'])).toEqual({
      restartKind: 'full',
      needsDepsRebuild: false,
    })
    expect(classifyPullChanges(['apps/desktop/scripts/live.ts'])).toEqual({
      restartKind: 'full',
      needsDepsRebuild: false,
    })
  })

  test('rebuilds workspace deps when packages/* change on pull', () => {
    const calls: string[] = []
    let revParseCount = 0
    const run = (cmd: string, args: readonly string[]) => {
      const key = `${cmd} ${args.join(' ')}`
      calls.push(key)
      if (key === 'git rev-parse --absolute-git-dir')
        return { status: 0, output: '/repo/.git/worktrees/dev\n' }
      if (key === 'git rev-parse --path-format=absolute --git-common-dir')
        return { status: 0, output: '/repo/.git\n' }
      if (key === 'git status --porcelain') return { status: 0, output: '' }
      if (key === 'git fetch origin main') return { status: 0, output: '' }
      if (key === 'git merge-base --is-ancestor HEAD origin/main') return { status: 0, output: '' }
      if (key === 'git rev-parse HEAD') {
        revParseCount += 1
        return { status: 0, output: revParseCount === 1 ? 'aaaaaaa1111111\n' : 'bbbbbbb2222222\n' }
      }
      if (key === 'git merge --ff-only origin/main') return { status: 0, output: '' }
      if (key.startsWith('git rev-list --count')) return { status: 0, output: '2\n' }
      if (key.includes('-- bun.lock')) return { status: 0, output: '' }
      if (key.startsWith('git diff --name-only'))
        return { status: 0, output: 'packages/ui/src/a.tsx\n' }
      if (key === 'bun run build:desktop-client-deps') return { status: 0, output: 'ok\n' }
      return { status: 0, output: '' }
    }

    const res = pullAndPrepareDevWorktree({
      run,
      checkout: '/repo/dev',
      env: { ADEA_DEV_WORKTREE: '1' },
    })
    expect(res.ok).toBe(true)
    expect(res.commits).toBe(2)
    expect(res.rebuiltDeps).toBe(true)
    expect(res.restartKind).toBe('reload')
    expect(calls).toContain('bun run build:desktop-client-deps')
  })
})

describe('dev.pull and the pinned Pi host', () => {
  const pin = { release: 'workspace-v10.19.0', sha256: 'a'.repeat(64) }
  /** A managed clone whose origin/main pins `pin`, `commits` ahead, and a scripted fetch answer. */
  function pullWith(input: {
    fetch: { status: number; output: string }
    commits?: number
    env?: Record<string, string>
    noRestart?: boolean
    pinOutput?: string
  }) {
    const calls: string[] = []
    const commits = input.commits ?? 1
    let moved = false
    const run = (cmd: string, args: readonly string[]) => {
      const key = `${cmd} ${args.join(' ')}`
      calls.push(key)
      if (key === 'git rev-parse --absolute-git-dir') return { status: 0, output: '/r/.git/w/dev' }
      if (key.endsWith('--git-common-dir')) return { status: 0, output: '/r/.git' }
      if (key.startsWith('git show origin/main:'))
        return { status: 0, output: input.pinOutput ?? JSON.stringify(pin) }
      if (key.startsWith('bun apps/desktop/scripts/prefetch-pi-host.ts')) return input.fetch
      if (key.startsWith('git merge --ff-only')) moved = true
      if (key === 'git rev-parse HEAD')
        return { status: 0, output: moved && commits ? 'bbbbbbb2' : 'aaaaaaa1' }
      if (key.startsWith('git rev-list --count')) return { status: 0, output: String(commits) }
      if (key.includes('-- bun.lock')) return { status: 0, output: '' }
      if (key.startsWith('git diff --name-only'))
        return { status: 0, output: 'apps/desktop/shell/src/pi-device/pi-host-pin.json\n' }
      return { status: 0, output: '' }
    }
    const result = pullAndPrepareDevWorktree({
      run,
      checkout: '/r/dev',
      env: { ADEA_DEV_WORKTREE: '1', ...input.env },
      ...(input.noRestart ? { noRestart: true } : {}),
    })
    return { calls, result, merged: moved }
  }
  const fetched = { status: 0, output: `{"release":"${pin.release}","state":"fetched"}\nwarn: x\n` }

  test('fetches the newly pinned host before the checkout moves, then restarts the shell', () => {
    const { calls, result } = pullWith({ fetch: fetched })
    expect(result).toMatchObject({
      ok: true,
      restartKind: 'shell',
      piHost: { release: pin.release, state: 'fetched' },
    })
    const fetchAt = calls.indexOf(
      `bun apps/desktop/scripts/prefetch-pi-host.ts ${JSON.stringify(pin)}`
    )
    expect(fetchAt).toBeGreaterThan(calls.indexOf('git fetch origin main'))
    expect(fetchAt).toBeLessThan(calls.indexOf('git merge --ff-only origin/main'))
  })

  test('a host that cannot be fetched stops the pull with nothing moved', () => {
    const { result, merged } = pullWith({
      fetch: { status: 1, output: 'The pi-host bundle download failed: 503\n' },
    })
    expect(merged).toBe(false)
    expect(result).toMatchObject({ ok: false, restartKind: 'none', changedFiles: [] })
    expect(result.message).toContain(pin.release)
    expect(result.message).toContain('nothing was updated')
    expect(result.message).toContain('download failed: 503')
  })

  test('already at main with the wrong host: fetches it and leaves the restart to the person', () => {
    const { result } = pullWith({ fetch: fetched, commits: 0 })
    expect(result).toMatchObject({ ok: true, restartKind: 'none' })
    expect(result.message).toContain('adea-dev restart --shell')
    const current = pullWith({ fetch: { status: 0, output: '{"state":"staged"}' }, commits: 0 })
    expect(current.result.message).not.toContain('restart')
  })

  test('--no-restart says the host waits for the next restart', () => {
    expect(pullWith({ fetch: fetched, noRestart: true }).result.message).toContain(
      'adea-dev restart --shell'
    )
  })

  test("a developer's own host and an unpinned main fetch nothing", () => {
    const refuse = { status: 1, output: 'not expected' }
    const own = { ADEA_PI_HOST_BUNDLE: '/b.js', ADEA_PI_HOST_BUNDLE_SHA256: 'c'.repeat(64) }
    for (const input of [
      { fetch: refuse, env: own },
      { fetch: refuse, pinOutput: '{"release":null,"sha256":null}' },
    ]) {
      const { calls, result } = pullWith(input)
      expect(result.ok).toBe(true)
      expect(calls.some((call) => call.startsWith('bun '))).toBe(false)
    }
  })

  test('a changed live runner module needs a new runner', () => {
    expect(classifyPullChanges(['scripts/desktop/stage-shell.ts']).restartKind).toBe('full')
    expect(classifyPullChanges(['scripts/desktop/live-preflight.ts']).restartKind).toBe('full')
    expect(classifyPullChanges(['scripts/desktop/doctor.ts']).restartKind).toBe('reload')
  })
})

describe('createDevControlUiBridge', () => {
  test('publishes request events and resolves when renderer replies', async () => {
    const published: Array<{ event: string; payload: Record<string, unknown> }> = []
    const bridge = createDevControlUiBridge({
      publish: (event, payload) => {
        published.push({ event, payload: payload as Record<string, unknown> })
      },
      defaultTimeoutMs: 500,
    })

    const promise = bridge.request('ui.state', {})
    expect(published).toHaveLength(1)
    expect(published[0]!.event).toBe('adea:dev-control-request')
    const requestId = published[0]!.payload.requestId as string
    expect(bridge.handleReply({ requestId, ok: true, result: { pathname: '/dev' } })).toBe(true)
    expect(await promise).toEqual({ pathname: '/dev' })
    expect(bridge.pendingCount()).toBe(0)
  })
})

/** `dev.pull` over a scripted checkout; `during` runs while the packages install. */
function pullHoldingWindow(input: {
  changed: string
  install?: { status: number; output: string }
  params?: Record<string, unknown>
}) {
  const dir = makeTempDir()
  const lock = join(dir, 'dev-pull.lock')
  const restarts: string[] = []
  let moved = false
  let during: string | undefined
  const handlers = createDevControlHandlers({
    appVersion: '0.0.0',
    pid: 4242,
    dataDir: dir,
    socketPath: join(dir, 'dev-control.sock'),
    checkout: dir,
    viteUrl: 'http://127.0.0.1:5179',
    shellPort: 4799,
    env: { ADEA_DEV_WORKTREE: '1' },
    run: (cmd, args) => {
      const key = `${cmd} ${args.join(' ')}`
      if (key === 'git rev-parse --absolute-git-dir') return { status: 0, output: '/r/.git/w/d' }
      if (key.endsWith('--git-common-dir')) return { status: 0, output: '/r/.git' }
      if (key.startsWith('git merge --ff-only')) moved = true
      if (key === 'git rev-parse HEAD') return { status: 0, output: moved ? 'bbb' : 'aaa' }
      if (key.startsWith('git rev-list --count')) return { status: 0, output: '1' }
      if (key.startsWith('git diff --name-only')) {
        const only = key.includes('-- bun.lock')
        return { status: 0, output: only && input.changed !== 'bun.lock' ? '' : input.changed }
      }
      if (key.startsWith('bun install')) {
        during = readFileSync(lock, 'utf8')
        return input.install ?? { status: 0, output: '' }
      }
      return { status: 0, output: '' }
    },
    isWindowFocused: () => true,
    focusWindow: () => {},
    herdrState: () => ({ status: 'ready', terminals: 0 }),
    requestRestart: (target) => restarts.push(target),
    runtimeScope: () => undefined,
    dispatchRuntime: async () => undefined,
    uiBridge: createDevControlUiBridge({ publish: () => {} }),
  })
  const result = handlers['dev.pull']!(input.params ?? {}) as Record<string, unknown>
  return { result, lock, restarts, during: () => during }
}

describe('dev.pull and the open window', () => {
  test('an update that changes packages holds the window until its own full restart', async () => {
    const { result, lock, restarts, during } = pullHoldingWindow({ changed: 'bun.lock' })
    expect(during()).toBe('4242\nwindow\n')
    expect(result).toMatchObject({ ok: true, scheduledRestart: 'full' })
    await Bun.sleep(700)
    expect(restarts).toEqual(['full'])
    expect(existsSync(lock)).toBe(true)
  })

  test('a failed install restarts nothing, says why, and lets errors show again', async () => {
    const { result, lock, restarts } = pullHoldingWindow({
      changed: 'bun.lock',
      install: { status: 1, output: 'no network\n' },
    })
    expect(result).toMatchObject({ ok: false, scheduledRestart: 'none' })
    expect(result.message).toContain('no network')
    await Bun.sleep(700)
    expect(restarts).toEqual([])
    expect(existsSync(lock)).toBe(false)
  })

  test('without a restart to follow the window is not held', () => {
    const { during } = pullHoldingWindow({ changed: 'bun.lock', params: { noRestart: true } })
    expect(during()).toBe('4242\n')
  })
})

describe('serveDevControl + CLI + MCP end-to-end over UDS', () => {
  test('serves status, logs, focus, runtime.execute, ui.state, and MCP tool dispatch', async () => {
    const dir = makeTempDir()
    const socketPath = join(dir, 'dev-control.sock')
    const logPath = join(dir, 'dev.log')
    writeFileSync(logPath, 'line 1\nline 2\nline 3\n', 'utf8')

    let focused = false
    const sent: [string, string][] = []
    const uiBridge = createDevControlUiBridge({
      publish: (_event, payload) => {
        const req = payload as { requestId: string; method: string }
        setTimeout(() => {
          uiBridge.handleReply({
            requestId: req.requestId,
            ok: true,
            result: { pathname: '/', method: req.method },
          })
        }, 5)
      },
    })

    const handlers = createDevControlHandlers({
      appVersion: '0.154.0',
      pid: 4242,
      dataDir: dir,
      socketPath,
      checkout: dir,
      viteUrl: 'http://127.0.0.1:5179',
      shellPort: 4799,
      env: {},
      run: () => ({ status: 0, output: 'abc1234\n' }),
      logPath,
      isWindowFocused: () => focused,
      focusWindow: () => {
        focused = true
      },
      herdrState: () => ({ status: 'ready', terminals: 3 }),
      requestRestart: () => {},
      runtimeScope: () => ({
        accountId: 'acc_1',
        workspaceId: 'ws_1',
        runtimeNodeId: 'node_1',
        runtimeSessionId: 'sess_1',
      }),
      dispatchRuntime: async (cmd) => ({ ok: true, operation: cmd.operation, payload: cmd.body }),
      invokeShell: async (cmd, args) => ({ invoked: cmd, args: args ?? {} }),
      terminals: {
        list: () => [{ id: 'term-1', address: 'local/term-1', state: 'live', cwd: dir }],
        read: async (id, lines) => `screen(${id}, ${lines})`,
        send: async (id, text) => {
          sent.push([id, text])
          return text.length
        },
      },
      uiBridge,
    })

    const server = serveDevControl(socketPath, handlers)
    servers.push(server)
    await waitForDevControlReady(socketPath, { timeoutMs: 2_000, pollIntervalMs: 25 })

    // Direct client call
    const status = await callDevControl<Record<string, unknown>>(socketPath, 'dev.status', {
      skipFetch: true,
    })
    expect(status.pid).toBe(4242)
    expect((status.herdr as Record<string, unknown>).terminals).toBe(3)

    // One-shot context + runtime discovery + shell invoke + terminal read + shim
    const ctx = await callDevControl<Record<string, unknown>>(socketPath, 'dev.context')
    expect((ctx.terminals as unknown[]).length).toBe(1)
    const runtimeList = await callDevControl<{ total: number }>(socketPath, 'runtime.list', {
      prefix: 'dev.terminal.',
    })
    expect(runtimeList.total).toBeGreaterThan(5)
    expect(await callDevControl(socketPath, 'shell.invoke', { cmd: 'adea_app_version' })).toEqual({
      invoked: 'adea_app_version',
      args: {},
    })
    expect(
      await callDevControl(socketPath, 'terminal.read', { terminalId: 'term-1', lines: 50 })
    ).toEqual({ terminalId: 'term-1', lines: 50, text: 'screen(term-1, 50)' })

    const shimPath = join(dir, 'bin', 'adea-dev')
    expect(
      ensureDevControlShim({ checkout: dir, socketPath, shimPath, bunPath: '/usr/bin/bun' })
    ).toBe(shimPath)
    expect(buildDevShimScript({ bunPath: '/usr/bin/bun', checkout: dir, socketPath })).toContain(
      'dev-control-bin.ts'
    )

    // CLI focus + logs + runtime + ui state
    const out: string[] = []
    const err: string[] = []
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), environment: {} }

    expect(await runDevControlCli(['focus', '--socket', socketPath], io)).toBe(0)
    expect(focused).toBe(true)

    expect(await runDevControlCli(['logs', '--lines', '2', '--socket', socketPath], io)).toBe(0)
    expect(out.slice(-2)).toEqual(['line 2', 'line 3'])

    out.length = 0
    expect(
      await runDevControlCli(
        ['runtime', 'dev.project.list', '{"limit":5}', '--socket', socketPath],
        io
      )
    ).toBe(0)
    expect(JSON.parse(out.join('\n'))).toEqual({
      ok: true,
      operation: 'dev.project.list',
      payload: { limit: 5 },
    })

    // Text for a terminal goes through the terminal port as given, Enter only when asked. It used
    // to go to `dev.terminal.input`, which hands out a stream and refuses text ("body.data").
    out.length = 0
    const send = ['terminal', 'send', 'term-1', 'ls -la']
    expect(await runDevControlCli([...send, '--enter', '--socket', socketPath], io)).toBe(0)
    expect(JSON.parse(out.join('\n'))).toEqual({ terminalId: 'term-1', bytes: 7 })
    await dispatchDevMcpTool(socketPath, 'adea_dev_terminal_send', {
      terminalId: 'term-1',
      text: 'q',
    })
    expect(sent).toEqual([
      ['term-1', 'ls -la\r'],
      ['term-1', 'q'],
    ])

    // MCP wrapper dispatch
    const uiState = await dispatchDevMcpTool(socketPath, 'adea_dev_ui_state', {})
    expect(uiState).toEqual({ pathname: '/', method: 'ui.state' })

    // Log tail filtering
    writeFileSync(
      logPath,
      '[STRICT_READ_UNTRACKED] noise\nreal error happened\nnormal line\n',
      'utf8'
    )
    expect(readDevLogTail(logPath, { lines: 10, noNoise: true }).lines).toEqual([
      'real error happened',
      'normal line',
    ])
    expect(readDevLogTail(logPath, { lines: 10, errorsOnly: true }).lines).toEqual([
      'real error happened',
    ])
    expect(err).toEqual([])
  })
})
