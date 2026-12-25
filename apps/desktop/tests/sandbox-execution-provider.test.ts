// The Sandbox execution provider (adea#329) against a fake `sbx`: capability states, create from
// the main checkout with the ref chosen in the guest, panes as the guest's own shell (wrapped by
// ADEA's shell integration when it is bash), a Docker Sandboxes
// restart reported as stopped (never as surviving), lifecycle through applySessionLifecycle,
// ports, mountless mode, and the environment every `sbx` child gets. Docker never runs here;
// real-device runs belong to #336.
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SessionExecutionContext } from '../../../packages/types/src/execution-mode'
import { deviceFolderHostId, sshFolderHostId } from '../../../packages/types/src/machine-host'
import { createHostExecutionProviders } from '../shell/src/dev-runtime/execution'
import {
  CODEX_NO_UPDATE_CHECK_LINE,
  GUEST_TRUST_LINES,
  classifySbxFailure,
  createSandboxExecutionProvider,
  forgeCloneUrl,
  guestBinding,
  guestListeningPorts,
  parseSbxList,
  parseWorkStatus,
  sandboxCapability,
  sandboxCapabilityState,
  sandboxHasHarness,
  sandboxName,
  type DockerSandboxesStatus,
} from '../shell/src/dev-runtime/execution/sandbox/provider'
import {
  resetTerminalAppearance,
  setTerminalAppearance,
} from '../shell/src/dev-runtime/terminal/terminal-appearance'
import { harnessCommandLine, shellWord } from '../shell/src/dev-runtime/terminal/harness-in-shell'
import { createSbxRunner, sbxChildEnv } from '../shell/src/dev-runtime/execution/sandbox/sbx'
import {
  fileSandboxStore,
  memorySandboxStore,
} from '../shell/src/dev-runtime/execution/sandbox/store'
import type { HostFacts } from '../shell/src/prerequisites/host'
import {
  cleanSbxScratch,
  fakeSbx,
  hostGit,
  projectId,
  repo,
  scratchDir,
  worktrees,
  type FakeOptions,
  ustarEntries,
} from './sbx-fake'
import { scope } from './worktree-fixtures'

afterAll(cleanSbxScratch)

const hostId = deviceFolderHostId(scope.runtimeNodeId)
const ready: DockerSandboxesStatus = { state: 'ready', version: '0.55.0' }

function provider(
  options: FakeOptions & {
    status?: DockerSandboxesStatus | undefined
    layout?: 'bare_managed'
    root?: string
    claudeHome?: string
    credentialsFile?: string
    warm?: boolean
  } = {}
) {
  const { base, linked } = repo()
  const sbx = fakeSbx({ guestTop: base, ...options })
  const gitHost = hostGit()
  const store = memorySandboxStore()
  const handoffDir = join(base, '..', 'handoff')
  let nextPort = 41_000
  const made = createSandboxExecutionProvider({
    // A warm sandbox is made in the background after each start; its own tests turn it on.
    warm: options.warm ?? false,
    scope,
    worktrees: worktrees(options.root === 'linked' ? linked : base, options.layout),
    sbx: sbx.run,
    docker: async () => ('status' in options ? options.status : ready),
    store,
    handoffDir,
    git: gitHost.run,
    freePort: async () => nextPort++,
    ...(options.claudeHome ? { claudeHome: options.claudeHome } : {}),
    ...(options.credentialsFile ? { credentialsFile: options.credentialsFile } : {}),
  })
  return { made, sbx, gitHost, store, base, linked, handoffDir }
}

const request = (basePath: string, extra: Record<string, unknown> = {}) => ({
  sessionId: 'session-1',
  projectId,
  hostId,
  basePath,
  ...extra,
})

describe('capability', () => {
  test('each Docker Sandboxes state is its own capability, and only ready starts', () => {
    const cases: [DockerSandboxesStatus | undefined, string, string][] = [
      [ready, 'ready', 'ready'],
      [{ state: 'missing', reason: 'not_installed' }, 'not_installed', 'needs_setup'],
      [{ state: 'missing', reason: 'outdated', version: '0.54.0' }, 'outdated', 'needs_setup'],
      [{ state: 'action_required', reason: 'sign_in' }, 'signed_out', 'needs_setup'],
      [
        { state: 'action_required', reason: 'permission', message: 'Allow KVM.' },
        'virtualization_unavailable',
        'needs_setup',
      ],
      [
        { state: 'unsupported', reason: 'virtualization', message: 'No KVM.' },
        'virtualization_unavailable',
        'needs_setup',
      ],
      [{ state: 'unsupported', reason: 'architecture' }, 'unsupported', 'unsupported'],
      [{ state: 'failed', reason: 'probe_failed' }, 'check_failed', 'needs_setup'],
      [undefined, 'check_failed', 'needs_setup'],
    ]
    for (const [status, state, capability] of cases) {
      expect(sandboxCapabilityState(status).state).toBe(state as never)
      expect(sandboxCapability(status).state).toBe(capability as never)
    }
    expect(sandboxCapabilityState({ ...ready, job: { state: 'running' } } as never).state).toBe(
      'installing'
    )
    expect(sandboxCapability({ state: 'missing', reason: 'outdated' })).toMatchObject({
      hint: 'Update Docker Sandboxes to 0.55.0 or later.',
    })
  })

  test('another machine, an offline one, and a missing provider fail closed', async () => {
    const { made } = provider()
    expect(await made.capability({ hostId, reachable: true })).toEqual({
      mode: 'sandbox',
      state: 'ready',
    })
    expect(
      await made.capability({ hostId: sshFolderHostId('box'), reachable: true })
    ).toMatchObject({ state: 'unsupported', reason: 'host_kind' })
    expect(await made.capability({ hostId, reachable: false })).toMatchObject({
      reason: 'host_offline',
    })
  })

  test('prepare refuses when Docker Sandboxes is not ready; sbx never runs', async () => {
    const { made, sbx, base } = provider({
      status: { state: 'action_required', reason: 'sign_in' },
    })
    await expect(made.prepare(request(base))).rejects.toMatchObject({
      code: 'prerequisite_missing',
      providerCode: 'signed_out',
    })
    expect(sbx.calls).toEqual([])
  })
})

describe('create and select the ref', () => {
  test('clones the main checkout, detaches, selects the ref in the guest and stores the guest path', async () => {
    const { made, sbx, store, base } = provider()
    const context = await made.prepare(request(base, { ref: 'feature/ref-a' }))
    const name = sandboxName('session-1')
    expect(context).toMatchObject({
      mode: 'sandbox',
      state: 'ready',
      // The guest's login shell names its panes, never the host's shell (#336 Q11).
      resource: { kind: 'sandbox', sandboxId: name, name, guestPath: base, shell: 'bash' },
    })
    expect(sbx.calls[0]).toEqual(['create', '--clone', '--name', name, 'shell', base])
    // Create starts it: no `sbx run -d` follows.
    expect(sbx.calls.some((call) => call[0] === 'run')).toBe(false)
    // One guest call finds the clone, selects the ref and names the login shell.
    const select = sbx.guestScripts.find((entry) => entry.script.includes('git fetch -q "$3"'))!
    expect(select.args).toEqual(['feature/ref-a', `adea/${name}`, '/run/sandbox/source'])
    expect(select.script).toContain('ADEA_LOGIN_SHELL=')
    expect(sbx.calls.filter((call) => call[0] === 'exec')).toHaveLength(1)
    expect(store.get('session-1')).toMatchObject({
      state: 'running',
      guestPath: base,
      baseSha: 'a'.repeat(40),
    })
    // Asking again is the same sandbox, never a second one.
    const again = await made.prepare(request(base))
    expect(again.resource).toEqual(context.resource)
    expect(sbx.calls.filter((call) => call[0] === 'create')).toHaveLength(1)
  })

  test('a create a crash interrupted is removed and made again', async () => {
    const { made, sbx, store, base } = provider()
    const name = sandboxName('session-1')
    await sbx.run(['create', '--clone', '--name', name, 'shell', base])
    store.put({
      sessionId: 'session-1',
      projectId,
      name,
      source: 'clone',
      basePath: base,
      branch: `adea/${name}`,
      state: 'creating',
      archived: false,
      panes: [],
      ports: [],
      generation: 1,
      updatedAt: new Date(0).toISOString(),
    })
    const context = await made.prepare(request(base))
    expect(context.state).toBe('ready')
    expect(sbx.calls.findIndex((call) => call[0] === 'rm')).toBeLessThan(
      sbx.calls.findLastIndex((call) => call[0] === 'create')
    )
  })

  test('a linked worktree or a bare managed repository is refused as the source', async () => {
    const fromWorktree = provider({ root: 'linked' })
    await expect(fromWorktree.made.prepare(request(fromWorktree.linked))).rejects.toMatchObject({
      providerCode: 'not_main_checkout',
    })
    expect(fromWorktree.sbx.calls).toEqual([])
    const bare = provider({ layout: 'bare_managed' })
    await expect(bare.made.prepare(request(bare.base))).rejects.toMatchObject({
      providerCode: 'not_main_checkout',
    })
  })

  test('a ref that is not one git name is refused before anything runs', async () => {
    const { made, sbx, base } = provider()
    await expect(made.prepare(request(base, { ref: '--upload-pack=x' }))).rejects.toMatchObject({
      code: 'context_unavailable',
    })
    expect(sbx.calls).toEqual([])
  })

  test('a guest that cannot answer its login shell fails the create, and the sandbox is removed', async () => {
    const { made, sbx, store, base } = provider({ shellProbe: 'fails' })
    await expect(made.prepare(request(base))).rejects.toMatchObject({
      providerCode: 'sbx_failed',
    })
    expect(sbx.calls.at(-1)).toEqual(['rm', '--force', sandboxName('session-1')])
    expect(sbx.sandboxes.size).toBe(0)
    expect(store.get('session-1')).toBeUndefined()
  })

  // #336 Q15: a failed create (sbx error "check MCP gateway") left refs/sandboxes/<name>/main and
  // the sandbox remote in the project. A failed create removes them with the half-made sandbox.
  test('a failed create removes the refs/sandboxes refs and the remote it left in the project', async () => {
    const { made, gitHost, base } = provider({ shellProbe: 'fails' })
    const name = sandboxName('session-1')
    gitHost.refs.push(`refs/sandboxes/${name}/main`)
    await expect(made.prepare(request(base))).rejects.toMatchObject({
      providerCode: 'sbx_failed',
    })
    const deleted = gitHost.calls.filter((call) => call[1] === 'update-ref').map((call) => call[3])
    expect(deleted).toEqual([`refs/sandboxes/${name}/main`])
    expect(gitHost.calls).toContainEqual([base, 'remote', 'remove', `sandbox-${name}`])
  })

  test('mountless mode clones from the forge over https; a refusal is a state, not a fallback', async () => {
    const { made, sbx, base } = provider()
    const context = await made.prepare(request(base, { source: 'forge' }))
    expect(sbx.calls[0]).toEqual(['create', '--name', sandboxName('session-1'), 'shell'])
    expect(sbx.guestScripts.find((entry) => entry.script.includes('git clone'))!.args[0]).toBe(
      'https://gitlab.example/team/app.git'
    )
    expect(context.resource).toMatchObject({ guestPath: '/home/agent/workspace/workspace' })
    const blocked = provider({ forgeClone: 'blocked' })
    await expect(
      blocked.made.prepare(request(blocked.base, { source: 'forge' }))
    ).rejects.toMatchObject({ providerCode: 'network_blocked' })
    const refused = provider({ forgeClone: 'refused' })
    await expect(
      refused.made.prepare(request(refused.base, { source: 'forge' }))
    ).rejects.toMatchObject({ providerCode: 'forge_refused' })
  })
})

describe('a warm sandbox for the next session', () => {
  const kits = ['docker.io/sbx/claude-mixin:latest', 'docker.io/sbx/codex-mixin:latest']
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
  const creates = (calls: readonly (readonly string[])[]) =>
    calls.filter((call) => call[0] === 'create')

  test('the next session in the project claims it: no create, its branch from HEAD now', async () => {
    const { made, sbx, store, base } = provider({ warm: true })
    await made.prepare(request(base, { kits }))
    await settle()
    // Made ahead, in the background, like the first: same project, kits and source.
    const warm = creates(sbx.calls)[1]!
    expect(warm.slice(0, 3)).toEqual(['create', '--clone', '--name'])
    expect(warm[3]).toMatch(/^adea-warm-[0-9a-f]{12}$/)
    expect(warm.slice(4)).toEqual(['--kit', kits[0], '--kit', kits[1], 'shell', base])
    const before = sbx.calls.length
    const second = await made.prepare(request(base, { sessionId: 'session-2', kits }))
    // Claimed: checked as listed and running, then one guest call; no create before it.
    const verbs = sbx.calls.slice(before).map((call) => call[0])
    expect(verbs.slice(0, verbs.indexOf('exec') + 1)).toEqual(['ls', 'exec'])
    expect(second.resource).toMatchObject({ name: warm[3], guestPath: base })
    expect(store.get('session-2')?.name).toBe(warm[3])
    const select = sbx.guestScripts.at(-1)!
    expect(select.args).toEqual(['HEAD', `adea/${sandboxName('session-2')}`, '/run/sandbox/source'])
    await settle()
    // And the one after gets a new warm sandbox.
    expect(creates(sbx.calls)).toHaveLength(3)
  })

  test('other choices, or another project, never claim it; it is replaced, not kept beside', async () => {
    const { made, sbx, base } = provider({ warm: true })
    await made.prepare(request(base, { kits }))
    await settle()
    const warm = creates(sbx.calls)[1]![3]!
    await made.prepare(request(base, { sessionId: 'session-2', kits: [kits[1]] }))
    await settle()
    // A real create for the different kits; the old warm sandbox removed, a new one made.
    expect(creates(sbx.calls)).toHaveLength(4)
    expect(sbx.calls).toContainEqual(['rm', '--force', warm])
    expect(sbx.sandboxes.has(warm)).toBe(false)
  })

  test('a project whose default is Sandbox gets one before its first session', async () => {
    const { made, sbx, store, base } = provider({ warm: true })
    await made.prewarmProject({ projectId, source: 'clone', kits })
    const warm = creates(sbx.calls)
    expect(warm).toHaveLength(1)
    expect(warm[0]!.slice(4)).toEqual(['--kit', kits[0], '--kit', kits[1], 'shell', base])
    expect(store.get('adea:warm')?.projectId).toBe(projectId)
    // Asked again (each preferences save): nothing, not even a Docker Sandboxes check.
    const before = sbx.calls.length
    await made.prewarmProject({ projectId, source: 'clone', kits })
    expect(sbx.calls).toHaveLength(before)
    // And the first session claims it instead of a create.
    const first = await made.prepare(request(base, { kits }))
    expect(first.resource).toMatchObject({ name: warm[0]![3] })
  })

  test('no warm sandbox ahead when Docker Sandboxes is not ready, or for an unknown project', async () => {
    const down = provider({ warm: true, status: { state: 'missing', reason: 'not_installed' } })
    await down.made.prewarmProject({ projectId, source: 'clone', kits })
    expect(creates(down.sbx.calls)).toHaveLength(0)
    const other = provider({ warm: true })
    await other.made.prewarmProject({ projectId: 'not-a-project', source: 'clone', kits })
    await other.made.prewarmProject({ projectId, source: 'forge', kits })
    expect(creates(other.sbx.calls)).toHaveLength(0)
  })

  test('folder sessions get one; worktree and forge sessions do not', async () => {
    const folder = provider({ warm: true })
    await folder.made.prepare(request(folder.base, { source: 'folder' }))
    await settle()
    expect(creates(folder.sbx.calls)).toHaveLength(2)
    const forge = provider({ warm: true })
    await forge.made.prepare(request(forge.base, { source: 'forge' }))
    await settle()
    expect(creates(forge.sbx.calls)).toHaveLength(1)
  })

  test('a made warm sandbox outlives the app; a half-made one is removed by reconcile', async () => {
    const { made, sbx, store, base } = provider({ warm: true })
    await made.prepare(request(base, { kits }))
    await settle()
    const warm = store.get('adea:warm')!
    expect(warm.state).toBe('running')
    // The app restarts: a new provider over the same store and sandboxes claims it.
    const again = () =>
      createSandboxExecutionProvider({
        warm: true,
        scope,
        worktrees: worktrees(base),
        sbx: sbx.run,
        docker: async () => ready,
        store,
        handoffDir: join(base, '..', 'handoff'),
        git: hostGit().run,
      })
    const next = again()
    expect(await next.reconcile()).toEqual([])
    const second = await next.prepare(request(base, { sessionId: 'session-2', kits }))
    expect(second.resource).toMatchObject({ name: warm.name })
    expect(creates(sbx.calls).some((call) => call.includes(sandboxName('session-2')))).toBe(false)
    await settle()
    // A warm sandbox the app quit while making is half-made: removed on the next start.
    const half = store.get('adea:warm')!
    store.put({ ...half, state: 'creating' })
    expect(await again().reconcile()).toEqual([half.name])
    expect(sbx.sandboxes.has(half.name)).toBe(false)
    expect(store.get('adea:warm')).toBeUndefined()
  })

  test('a stopped warm sandbox is started again: by warmUp, or when claimed', async () => {
    const { made, sbx, store, base } = provider({ warm: true })
    await made.prepare(request(base, { kits }))
    await settle()
    const warm = store.get('adea:warm')!
    sbx.daemonRestart()
    await made.warmUp()
    expect(sbx.calls).toContainEqual(['run', '-d', '--name', warm.name])
    expect(sbx.sandboxes.get(warm.name)?.state).toBe('running')
    sbx.daemonRestart()
    const second = await made.prepare(request(base, { sessionId: 'session-2', kits }))
    expect(second.resource).toMatchObject({ name: warm.name })
    expect(sbx.sandboxes.get(warm.name)?.state).toBe('running')
  })

  test('one removed outside ADEA is forgotten, and the session creates its own', async () => {
    const { made, sbx, store, base } = provider({ warm: true })
    await made.prepare(request(base, { kits }))
    await settle()
    const warm = store.get('adea:warm')!
    sbx.sandboxes.delete(warm.name)
    const second = await made.prepare(request(base, { sessionId: 'session-2', kits }))
    expect(second.resource).toMatchObject({ name: sandboxName('session-2') })
  })

  test('a session started while the warm sandbox is still being made waits for it', async () => {
    const { made, sbx, base } = provider({ warm: true })
    await made.prepare(request(base, { kits }))
    // No settle: the warm create is still running.
    const second = await made.prepare(request(base, { sessionId: 'session-2', kits }))
    expect(second.resource?.name).toMatch(/^adea-warm-/)
    expect(
      creates(sbx.calls).filter((call) => !String(call[3]).startsWith('adea-warm-'))
    ).toHaveLength(1)
  })
})

describe('every way the code gets in', () => {
  test("the chosen harnesses are Docker's agent kits on the shell sandbox; a flag is no kit", async () => {
    const { made, sbx, base } = provider()
    const kits = ['docker.io/sbx/claude-mixin:latest', 'docker.io/sbx/codex-mixin:latest']
    await made.prepare(request(base, { kits }))
    expect(sbx.calls[0]).toEqual([
      'create',
      '--clone',
      '--name',
      sandboxName('session-1'),
      '--kit',
      kits[0],
      '--kit',
      kits[1],
      'shell',
      base,
    ])
    const refused = provider()
    await expect(
      refused.made.prepare(
        request(refused.base, { sessionId: 'session-2', kits: ['--network=host'] })
      )
    ).rejects.toMatchObject({ code: 'context_unavailable' })
  })

  // Dec 11 feedback: `/login` in a sandbox failed with HTTP 401, the sandbox proxy's refusal
  // without sbx's anthropic approval. ADEA adds each agent's approval before the create.
  test('a Claude Code or Codex sandbox is created after sbx approves its sign-in', async () => {
    const probe = repo()
    const credentialsFile = join(probe.base, '..', 'sbx', 'credentials.yaml')
    const { made, base } = provider({ credentialsFile })
    await made.prepare(request(base, { kits: [] }))
    expect(existsSync(credentialsFile)).toBe(false)
    await made.prepare(
      request(base, { sessionId: 'session-2', kits: ['docker.io/sbx/claude-mixin:latest'] })
    )
    expect(readFileSync(credentialsFile, 'utf8')).toContain('  anthropic:\n')
    expect(readFileSync(credentialsFile, 'utf8')).not.toContain('  openai:\n')
    // Codex's sign-in, as `openai`, the same way.
    await made.prepare(
      request(base, { sessionId: 'session-3', kits: ['docker.io/sbx/codex-mixin:latest'] })
    )
    expect(readFileSync(credentialsFile, 'utf8')).toContain('  openai:\n')
  })

  test('every Claude Code sandbox with a workspace mounts one shared ~/.claude, owner-only', async () => {
    const probe = repo()
    const claudeHome = join(probe.base, '..', 'sandbox-claude')
    const { made, sbx, base } = provider({ claudeHome })
    const claude = 'docker.io/sbx/claude-mixin:latest'
    const context = await made.prepare(request(base, { kits: [claude] }))
    const name = sandboxName('session-1')
    expect(sbx.calls[0]).toEqual([
      'create',
      '--clone',
      '--name',
      name,
      '--kit',
      claude,
      'shell',
      base,
      `${claudeHome}:/home/agent/.claude`,
    ])
    expect(statSync(claudeHome).mode & 0o777).toBe(0o700)
    // Chat follows Claude Code through the shared folder, by the guest's own folder.
    expect(made.harnessView(context.sessionId)).toEqual({ guestPath: base, claudeHome })
    // A forge sandbox has no workspace mount to put the shared folder after: it keeps its own.
    await made.prepare(request(base, { sessionId: 'session-2', source: 'forge', kits: [claude] }))
    expect(
      sbx.calls.find((call) => call[0] === 'create' && call[2] === sandboxName('session-2'))
    ).toEqual(['create', '--name', sandboxName('session-2'), '--kit', claude, 'shell'])
    expect(made.harnessView('session-2')).toEqual({ guestPath: '/home/agent/workspace/workspace' })
    // Without the Claude Code kit nothing is mounted, and chat has no shared folder to read.
    await made.prepare(
      request(base, { sessionId: 'session-3', kits: ['docker.io/sbx/codex-mixin:latest'] })
    )
    expect(
      sbx.calls.find((call) => call[0] === 'create' && call[3] === sandboxName('session-3'))
    ).toEqual([
      'create',
      '--clone',
      '--name',
      sandboxName('session-3'),
      '--kit',
      'docker.io/sbx/codex-mixin:latest',
      'shell',
      base,
    ])
    expect(made.harnessView('session-3')).toEqual({ guestPath: base })
    expect(made.harnessView('nobody')).toBeUndefined()
  })

  test('folder mounts the project folder read-write and switches nothing in it', async () => {
    const { made, sbx, gitHost, base } = provider()
    const context = await made.prepare(request(base, { source: 'folder' }))
    expect(sbx.calls[0]).toEqual(['create', '--name', sandboxName('session-1'), 'shell', base])
    expect(context.resource).toMatchObject({ guestPath: base })
    // No branch is made or checked out: the folder keeps what it has.
    expect(sbx.guestScripts.some((entry) => entry.script.includes('checkout'))).toBe(false)
    expect(gitHost.calls.some((call) => call[1] === 'worktree')).toBe(false)
  })

  test("worktree makes a host worktree and mounts it with the repository's git folder", async () => {
    const { base } = repo()
    const sbx = fakeSbx({ guestTop: base })
    const gitHost = hostGit()
    const store = memorySandboxStore()
    const made = createSandboxExecutionProvider({
      // A warm sandbox is made in the background after each start; its own tests turn it on.
      warm: false,
      scope,
      worktrees: worktrees(base),
      sbx: sbx.run,
      docker: async () => ready,
      store,
      handoffDir: join(base, '..', 'handoff'),
      git: gitHost.run,
      worktreeBaseDir: () => '/work/adea-worktrees/base',
    })
    const name = sandboxName('session-1')
    const context = await made.prepare(request(base, { source: 'worktree', ref: 'main' }))
    const path = `/work/adea-worktrees/base/${name}`
    expect(gitHost.calls).toContainEqual([
      base,
      'worktree',
      'add',
      '-b',
      `adea/${name}`,
      '--',
      path,
      'main',
    ])
    expect(sbx.calls[0]).toEqual(['create', '--name', name, 'shell', path, `${base}/.git`])
    expect(context.resource).toMatchObject({ guestPath: path })
    expect(store.get('session-1')?.worktreePath).toBe(path)
    // Its work is on this computer: delete exports nothing from the guest.
    await made.remove(context)
    expect(sbx.guestScripts.some((entry) => entry.script.includes('format-patch'))).toBe(false)
  })

  test('a worktree sandbox that fails to start takes its new worktree with it', async () => {
    const { base } = repo()
    const sbx = fakeSbx({ guestTop: base, shellProbe: 'fails' })
    const gitHost = hostGit()
    const made = createSandboxExecutionProvider({
      // A warm sandbox is made in the background after each start; its own tests turn it on.
      warm: false,
      scope,
      worktrees: worktrees(base),
      sbx: sbx.run,
      docker: async () => ready,
      store: memorySandboxStore(),
      handoffDir: join(base, '..', 'handoff'),
      git: gitHost.run,
      worktreeBaseDir: () => '/work/adea-worktrees/base',
    })
    const name = sandboxName('session-1')
    await expect(made.prepare(request(base, { source: 'worktree' }))).rejects.toMatchObject({
      providerCode: 'sbx_failed',
    })
    expect(gitHost.calls).toContainEqual([
      base,
      'worktree',
      'remove',
      '--force',
      '--',
      `/work/adea-worktrees/base/${name}`,
    ])
    expect(gitHost.calls).toContainEqual([base, 'branch', '-D', `adea/${name}`])
  })

  test('a host worktree with no folder to go in says why the sandbox did not start', async () => {
    const { base } = repo()
    const made = createSandboxExecutionProvider({
      warm: false,
      scope,
      worktrees: worktrees(base),
      sbx: fakeSbx({ guestTop: base }).run,
      docker: async () => ready,
      store: memorySandboxStore(),
      handoffDir: join(base, '..', 'handoff'),
      git: hostGit().run,
      worktreeBaseDir: () => {
        throw { code: 'unauthorized_root', message: "This project's .adea folder is a link." }
      },
    })
    await expect(made.prepare(request(base, { source: 'worktree' }))).rejects.toMatchObject({
      providerCode: 'sbx_failed',
      message: expect.stringContaining("This project's .adea folder is a link."),
    })
  })
})

describe('panes, survival and a Docker Sandboxes restart', () => {
  test("panes run the guest's login shell in colour; a daemon restart is reported, not hidden", async () => {
    const { made, sbx, base } = provider()
    const context = await made.prepare(request(base))
    const name = sandboxName('session-1')
    const first = made.paneLaunch(context, 'pane-1')
    expect(first.args).toEqual([
      'exec',
      '-it',
      '-e',
      'TERM=xterm-256color',
      '-e',
      'COLORTERM=truecolor',
      '-e',
      'TERM_PROGRAM=Adea',
      '-w',
      base,
      name,
      'sh',
      '-c',
      'exec "${SHELL:-/bin/bash}" -l',
    ])
    expect(first).toMatchObject({ pane: 'pane-1', wrapped: false })
    await sbx.run(first.args)
    await sbx.run(made.paneLaunch(context, 'pane-2').args)
    expect(() => made.paneLaunch(context, 'pane;rm')).toThrow()
    expect(await made.status(context)).toEqual({ state: 'running', lostPanes: [] })

    sbx.daemonRestart()
    const resumed = await made.resume(context)
    expect(resumed.state).toBe('stopped')
    expect(await made.status(resumed)).toEqual({
      state: 'stopped',
      stoppedBy: 'outside',
      lostPanes: ['pane-1', 'pane-2'],
      action: 'restart',
    })
    expect(() => made.paneLaunch(resumed, 'pane-1')).toThrow()

    const restarted = await made.restart(resumed)
    expect(restarted.state).toBe('ready')
    expect(restarted.generation).toBeGreaterThan(context.generation)
    expect(await made.status(restarted)).toEqual({ state: 'running', lostPanes: [] })
  })

  // Dec 12 feedback: `ls` in a sandbox pane was plain white. The guest learns what a host shell
  // learns of its terminal: colour depth, the terminal's name, and whether it is dark or light.
  test("a pane's guest gets the terminal's colour signals, the appearance once it is known", async () => {
    const { made, base } = provider()
    const context = await made.prepare(request(base))
    const passed = (args: readonly string[]) =>
      args.filter((_, index) => args[index - 1] === '-e' && index < args.indexOf('-w'))
    resetTerminalAppearance()
    expect(passed(made.paneLaunch(context, 'pane-1').args)).toEqual([
      'TERM=xterm-256color',
      'COLORTERM=truecolor',
      'TERM_PROGRAM=Adea',
    ])
    setTerminalAppearance('dark')
    expect(passed(made.paneLaunch(context, 'pane-2').args)).toContain('COLORFGBG=15;0')
    setTerminalAppearance('light')
    expect(passed(made.paneLaunch(context, 'pane-3').args)).toContain('COLORFGBG=0;15')
    resetTerminalAppearance()
  })

  // A new session's default harness launches in its sandbox only when the sandbox has it.
  test('a sandbox has the harnesses of its kits, and Pi, which the guest fetches', async () => {
    const { made, base } = provider()
    const kits = ['docker.io/sbx/claude-mixin:latest']
    await made.prepare(request(base, { kits }))
    expect(made.hasHarness('session-1', 'claude-code')).toBe(true)
    expect(made.hasHarness('session-1', 'codex')).toBe(false)
    expect(made.hasHarness('session-1', 'pi')).toBe(true)
    expect(made.hasHarness('session-1', undefined)).toBe(false)
    expect(made.hasHarness('session-unknown', 'claude-code')).toBeUndefined()
    expect(sandboxHasHarness(['docker.io/sbx/codex-mixin@sha256:' + 'a'.repeat(64)], 'codex')).toBe(
      true
    )
    expect(sandboxHasHarness([], 'gemini')).toBe(false)
  })

  // #336 Ubuntu run: right after `sbx run -d` the host's `sandbox-<name>` remote is not ready
  // yet, and a pane launched then printed sbx's warning. Restart waits for it to answer.
  test('Restart waits for the clone sandbox remote to answer before panes launch', async () => {
    const { base } = repo()
    const sbx = fakeSbx({ guestTop: base })
    const gitHost = hostGit()
    let notReady = 2
    const lsRemote: string[] = []
    const slept: number[] = []
    const made = createSandboxExecutionProvider({
      // A warm sandbox is made in the background after each start; its own tests turn it on.
      warm: false,
      scope,
      worktrees: worktrees(base),
      sbx: sbx.run,
      docker: async () => ready,
      store: memorySandboxStore(),
      handoffDir: join(base, '..', 'handoff'),
      git: async (args, cwd) => {
        if (args[0] === 'ls-remote') {
          lsRemote.push(args.at(-1)!)
          if (notReady > 0) {
            notReady -= 1
            return { exitCode: 128, stdout: '', stderr: 'not ready' }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        return gitHost.run(args, cwd)
      },
      sleep: async (ms) => {
        slept.push(ms)
      },
    })
    const context = await made.prepare(request(base))
    sbx.daemonRestart()
    const stopped = await made.resume(context)
    const restarted = await made.restart(stopped)
    expect(restarted.state).toBe('ready')
    expect(lsRemote).toEqual(Array(3).fill(`sandbox-${sandboxName('session-1')}`))
    expect(slept).toHaveLength(2)
  })

  test('a sandbox removed outside ADEA resumes as failed', async () => {
    const { made, sbx, base } = provider()
    const context = await made.prepare(request(base))
    sbx.sandboxes.clear()
    expect((await made.resume(context)).state).toBe('failed')
  })
})

describe('lifecycle through applySessionLifecycle', () => {
  function host() {
    const { base } = repo()
    const sbx = fakeSbx({ guestTop: base })
    const gitHost = hostGit()
    const handoffDir = join(base, '..', 'handoff')
    const providers = createHostExecutionProviders({
      scope,
      worktrees: worktrees(base) as never,
      baseDirFor: () => join(base, '..', 'worktrees'),
      sandbox: {
        sbx: sbx.run,
        docker: async () => ready,
        store: memorySandboxStore(),
        handoffDir,
        git: gitHost.run,
        freePort: async () => 42_000,
      },
    })
    const session = { id: 'session-1', projectId, executionMode: 'sandbox' as const }
    return { providers, sbx, gitHost, base, handoffDir, session }
  }

  test('stop is sbx stop; archive keeps; close and disconnect never reach sbx', async () => {
    const { providers, sbx, base, session } = host()
    expect(providers.registry.has('sandbox')).toBe(true)
    await providers.sandbox!.prepare(request(base))
    const before = sbx.calls.length
    await providers.applySessionLifecycle('close_pane', session)
    await providers.applySessionLifecycle('detach_client', session)
    expect(sbx.calls.length).toBe(before)
    const stopped = await providers.applySessionLifecycle('stop_session', session)
    expect(stopped.context?.state).toBe('stopped')
    expect(sbx.calls.at(-1)).toEqual(['stop', sandboxName('session-1')])
    expect(await providers.sandbox!.status(stopped.context!)).toMatchObject({
      stoppedBy: 'adea',
      action: 'restart',
    })
    const archived = await providers.applySessionLifecycle('archive_session', session)
    expect(archived.context?.state).toBe('archived')
    expect(sbx.sandboxes.has(sandboxName('session-1'))).toBe(true)
  })

  // #336 Q18: an archived session's sandbox is recorded archived; a restored one is not, and reads
  // stopped with Restart rather than archived.
  // `sbx stop` drops the `sandbox-<name>` remote and `refs/remotes/sandbox-<name>/*`; `sbx run -d`
  // puts them back. Restart after a restore is that `run -d`.
  test('restoring an archived session takes its sandbox out of the archive, still stopped', async () => {
    const { providers, sbx, base, session } = host()
    await providers.sandbox!.prepare(request(base))
    const archived = await providers.applySessionLifecycle('archive_session', session)
    expect(archived.context?.state).toBe('archived')
    const restored = await providers.sandbox!.unarchive(archived.context!)
    expect(restored.state).toBe('stopped')
    expect(providers.sandbox!.storedContext(session.id)?.state).not.toBe('archived')
    const before = sbx.calls.length
    const restarted = await providers.sandbox!.restart(restored)
    expect(sbx.calls.slice(before)[0]).toEqual(['run', '-d', '--name', sandboxName('session-1')])
    expect(restarted.state).toBe('ready')
  })

  test('delete is blocked while the guest holds unsaved work, unless the loss was confirmed', async () => {
    const { providers, sbx, base, session } = host()
    await providers.sandbox!.prepare(request(base))
    sbx.sandboxes.get(sandboxName('session-1'))!.dirty = true
    const blocked = await providers.applySessionLifecycle('delete_environment', session)
    expect(blocked.plan).toMatchObject({ state: 'blocked', reason: 'dirty' })
    expect(sbx.sandboxes.has(sandboxName('session-1'))).toBe(true)
  })

  test('delete exports the work, then rm --force, then cleans refs/sandboxes and the remote', async () => {
    const { providers, sbx, gitHost, base, handoffDir, session } = host()
    await providers.sandbox!.prepare(request(base))
    const name = sandboxName('session-1')
    gitHost.refs.push(`refs/sandboxes/${name}/adea/${name}`)
    sbx.sandboxes.get(name)!.dirty = true
    const done = await providers.applySessionLifecycle('delete_environment', session, {
      confirmedLoss: true,
    })
    expect(done.plan.state).toBe('ready')
    expect(readFileSync(join(handoffDir, name, 'commits.patch'), 'utf8')).toContain('[PATCH] s1')
    expect(existsSync(join(handoffDir, name, 'changes.diff'))).toBe(true)
    const fetch = gitHost.calls.find((call) => call[1] === 'fetch')!
    expect(fetch).toEqual([
      base,
      'fetch',
      '-q',
      `sandbox-${name}`,
      `+refs/heads/adea/${name}:refs/adea/sandboxes/${name}/adea/${name}`,
    ])
    const rmAt = sbx.calls.findIndex((call) => call[0] === 'rm')
    expect(sbx.calls[rmAt]).toEqual(['rm', '--force', name])
    expect(sbx.sandboxes.has(name)).toBe(false)
    const deleted = gitHost.calls.filter((call) => call[1] === 'update-ref').map((call) => call[3])
    expect(deleted).toEqual([`refs/sandboxes/${name}/adea/${name}`])
    expect(gitHost.calls.some((call) => call[1] === 'remote' && call[2] === 'remove')).toBe(true)
    expect(providers.sandbox!.storedContext('session-1')).toBeUndefined()
  })
})

// #336 Q18 (omarchy): deleting an archived Sandbox session lost an untracked guest file. Every
// part of the guest's work its status names is exported, or the delete is refused.
describe('delete keeps every part of the work', () => {
  test('untracked files go into the handoff as a tar and a list, besides the diff', async () => {
    const { made, sbx, handoffDir, base } = provider()
    const context = await made.prepare(request(base))
    const name = sandboxName('session-1')
    const box = sbx.sandboxes.get(name)!
    box.dirty = true
    box.untracked = ['notes.md', 'img/new.png']
    await made.remove(await made.archive(context))
    // #336 Q18 recheck: the tar holds the files themselves, not an empty archive.
    expect(ustarEntries(readFileSync(join(handoffDir, name, 'untracked.tar')))).toEqual([
      { path: 'notes.md', text: 'content of notes.md\n' },
      { path: 'img/new.png', text: 'content of img/new.png\n' },
    ])
    expect(readFileSync(join(handoffDir, name, 'untracked.txt'), 'utf8')).toBe(
      'notes.md\nimg/new.png\n'
    )
    // The diff holds the tracked change alone; the untracked files are the tar's.
    const diff = readFileSync(join(handoffDir, name, 'changes.diff'), 'utf8')
    expect(diff).toBe('diff --git a/x b/x\n')
    // Nothing was staged in the guest: the export only reads.
    expect(box.staged).toEqual([])
    expect(sbx.guestScripts.some(({ script }) => script.includes('git add'))).toBe(false)
    const order = sbx.guestScripts.map(({ script }) =>
      script.includes('ls-files --others') ? 'tar' : script.includes('git diff') ? 'diff' : ''
    )
    expect(order.filter(Boolean)).toEqual(['tar', 'diff'])
    expect(sbx.sandboxes.has(name)).toBe(false)
  })

  test('untracked files alone write a tar and no diff', async () => {
    const { made, sbx, handoffDir, base } = provider()
    const context = await made.prepare(request(base))
    const name = sandboxName('session-1')
    sbx.sandboxes.get(name)!.untracked = ['only.txt']
    await made.remove(await made.archive(context))
    expect(ustarEntries(readFileSync(join(handoffDir, name, 'untracked.tar')))).toEqual([
      { path: 'only.txt', text: 'content of only.txt\n' },
    ])
    expect(existsSync(join(handoffDir, name, 'changes.diff'))).toBe(false)
  })

  test('a fetched branch never stands in for an export that failed: the sandbox is kept', async () => {
    for (const part of ['status', 'changes', 'untracked'] as const) {
      const { made, sbx, gitHost, base } = provider()
      const context = await made.prepare(request(base))
      const box = sbx.sandboxes.get(sandboxName('session-1'))!
      box.dirty = true
      box.untracked = ['notes.md']
      box.failing.add(part)
      await expect(made.remove(context)).rejects.toMatchObject({ providerCode: 'export_failed' })
      expect(sbx.sandboxes.has(sandboxName('session-1'))).toBe(true)
      expect(sbx.calls.some((call) => call[0] === 'rm')).toBe(false)
      // The host fetch would have answered; it is not proof the work is saved.
      expect(gitHost.calls.filter((call) => call[1] === 'update-ref')).toEqual([])
    }
  })

  test('a sandbox already gone has nothing left to export and is let go', async () => {
    const { made, sbx, base } = provider()
    const context = await made.prepare(request(base))
    sbx.sandboxes.clear()
    await made.remove(context)
    expect(made.storedContext('session-1')).toBeUndefined()
  })

  test('the work before a delete is counted, and a stopped sandbox is stopped again', async () => {
    const { made, sbx, base } = provider()
    const context = await made.prepare(request(base))
    const name = sandboxName('session-1')
    const box = sbx.sandboxes.get(name)!
    box.dirty = true
    box.untracked = ['a', 'b']
    box.commits = 3
    const archived = await made.archive(context)
    expect(box.state).toBe('stopped')
    expect(await made.workBeforeDelete(archived)).toMatchObject({
      dirty: true,
      unpushed: true,
      uncommitted: 1,
      untracked: 2,
      commits: 3,
    })
    // The confirm names the files (#344 Q18): the untracked ones are among them.
    expect((await made.workBeforeDelete(archived))?.files).toEqual(
      expect.arrayContaining(['a', 'b'])
    )
    expect(box.state).toBe('stopped')
    box.failing.add('status')
    expect(await made.workBeforeDelete(archived)).toBeUndefined()
  })

  test('the status parse tells untracked from changed files', () => {
    expect(parseWorkStatus(' M a\n?? b c\nR  d -> e\n@@\n2\n')).toEqual({
      dirty: true,
      unpushed: true,
      uncommitted: 2,
      untracked: 1,
      commits: 2,
      untrackedPaths: ['b c'],
      files: ['a', 'b c', 'e'],
    })
    expect(parseWorkStatus('@@\n0\n')).toMatchObject({ dirty: false, unpushed: false })
    expect(parseWorkStatus('garbage')).toBeUndefined()
  })
})

describe('ports', () => {
  test('publishes on loopback and says when the guest server listens on loopback only', async () => {
    const { made, sbx, base } = provider()
    const context = await made.prepare(request(base))
    const open = await made.publishPort(context, 3000)
    expect(open).toEqual({
      hostPort: 41_000,
      guestPort: 3000,
      url: 'http://127.0.0.1:41000',
      guestBinding: 'all',
    })
    expect(sbx.calls.find((call) => call[0] === 'port')).toEqual([
      'port',
      'publish',
      sandboxName('session-1'),
      '41000:3000',
    ])
    expect((await made.publishPort(context, 3001)).guestBinding).toBe('loopback_only')
    expect((await made.publishPort(context, 3000)).hostPort).toBe(41_000)
    await made.unpublishPort(context, 41_000)
    expect(sbx.calls.at(-1)).toEqual(['port', 'unpublish', sandboxName('session-1'), '41000:3000'])
  })

  test('guest listings', () => {
    expect(guestBinding('LISTEN 0 5 [::]:8080 [::]:*', 8080)).toBe('all')
    expect(guestBinding('tcp 0 0 127.0.0.1:5173 0.0.0.0:* LISTEN', 5173)).toBe('loopback_only')
    expect(guestBinding('', 5173)).toBe('not_listening')
    expect(
      guestListeningPorts(
        [
          'LISTEN 0 5 0.0.0.0:8080 0.0.0.0:*',
          'LISTEN 0 5 [::]:8080 [::]:*',
          'tcp 0 0 127.0.0.1:5173 0.0.0.0:* LISTEN',
          'tcp 0 0 127.0.0.1:6000 127.0.0.1:3000 ESTABLISHED',
          'LISTEN 0 5 192.168.1.2:9000 0.0.0.0:*',
          'LISTEN 0 5 [::1]:1234junk [::]:*',
        ].join('\n')
      )
    ).toEqual([5173, 8080])
  })

  test('stop removes only the session mappings and a prior context cannot publish after restart', async () => {
    const { made, sbx, base, store } = provider()
    const context = await made.prepare(request(base))
    const name = sandboxName(context.sessionId)
    const box = sbx.sandboxes.get(name)!
    await sbx.run(['port', 'publish', name, '41234:3000'], {})
    await made.publishPort(context, 3000)

    const stopped = await made.stop(context)
    expect([...box.ports]).toEqual(['41234:3000'])
    expect(store.get(context.sessionId)?.ports).toEqual([])
    const restarted = await made.restart(stopped, stopped.generation)
    await expect(made.publishPort(context, 3000)).rejects.toMatchObject({ code: 'stale_context' })
    expect(await made.publishPort(restarted, 3000)).toMatchObject({ hostPort: 41_001 })
  })

  test('publishing after an external stop does not wake the guest and restart clears old mappings', async () => {
    const { made, sbx, base, store } = provider()
    const context = await made.prepare(request(base))
    const name = sandboxName(context.sessionId)
    expect(await made.listeningPorts(context)).toEqual([3000, 3001])
    await made.publishPort(context, 3000)
    await sbx.run(['stop', name], {})

    const before = sbx.calls.length
    await expect(made.listeningPorts(context)).rejects.toMatchObject({
      code: 'context_unavailable',
    })
    await expect(made.publishPort(context, 3001)).rejects.toMatchObject({
      code: 'context_unavailable',
    })
    expect(sbx.calls.slice(before).map(([verb]) => verb)).toEqual(['ls', 'ls'])
    const stopped = await made.resume(context)
    await made.restart(stopped, stopped.generation)
    expect([...sbx.sandboxes.get(name)!.ports]).toEqual([])
    expect(store.get(context.sessionId)?.ports).toEqual([])
  })
})

describe('sbx output and names', () => {
  test('lists, failures and forge URLs', () => {
    expect(
      parseSbxList(
        JSON.stringify([
          { name: 'adea-a', status: 'running' },
          { name: 'adea-b', status: 'stopped' },
        ])
      )
    ).toEqual([
      { name: 'adea-a', state: 'running' },
      { name: 'adea-b', state: 'stopped' },
    ])
    expect(parseSbxList('{"sandboxes":[{"Name":"adea-c","State":"Running"}]}')).toEqual([
      { name: 'adea-c', state: 'running' },
    ])
    expect(parseSbxList('not json')).toEqual([])
    expect(classifySbxFailure('error: not logged in')).toBe('signed_out')
    // #348: a locked login keyring after a reboot, with its own message.
    expect(
      classifySbxFailure('ERROR: docker login: the OS keychain is locked; unlock it and retry')
    ).toBe('keyring_locked')
    expect(classifySbxFailure('clone mode is not supported from a Git worktree')).toBe(
      'not_main_checkout'
    )
    expect(classifySbxFailure('403 Forbidden')).toBe('network_blocked')
    expect(classifySbxFailure('boom')).toBe('sbx_failed')
    expect(forgeCloneUrl('git@gitlab.com:adea/app.git')).toBe('https://gitlab.com/adea/app.git')
    expect(forgeCloneUrl('https://user:secret@gitlab.com/adea/app.git')).toBe(
      'https://gitlab.com/adea/app.git'
    )
    expect(forgeCloneUrl('/srv/repo.git')).toBeUndefined()
    expect(sandboxName('session-1')).toMatch(/^adea-[0-9a-f]{12}$/)
    expect(sandboxName('session-1')).toBe(sandboxName('session-1'))
  })

  test('the file store survives a restart and keeps the guest path', async () => {
    const dir = scratchDir('adea-sbx-store-')
    const path = join(dir, 'sessions.json')
    const { base } = repo()
    const sbx = fakeSbx({ guestTop: base })
    const make = () =>
      createSandboxExecutionProvider({
        // A warm sandbox is made in the background after each start; its own tests turn it on.
        warm: false,
        scope,
        worktrees: worktrees(base),
        sbx: sbx.run,
        docker: async () => ready,
        store: fileSandboxStore(path),
        handoffDir: join(dir, 'handoff'),
        git: hostGit().run,
      })
    const context = await make().prepare(request(base))
    const stored = make().storedContext('session-1')
    expect(stored).toMatchObject({ state: 'unknown', resource: context.resource })
    expect((await make().resume(stored as SessionExecutionContext)).state).toBe('ready')
  })
})

describe('the sbx child environment', () => {
  const facts: HostFacts = {
    platform: 'linux',
    arch: 'x64',
    env: {
      PATH: '/usr/bin',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      SSH_AGENT_PID: '42',
      GITLAB_TOKEN: 'glpat-secret',
      XDG_STATE_HOME: '/home/me/.state',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      DOCKER_SANDBOXES_ROOT_SIZE: '8g',
    },
    home: '/home/me',
  }

  test('carries the opt-outs and sbx state, never the SSH agent or a token', () => {
    const env = sbxChildEnv(facts)
    expect(env.SBX_NO_TELEMETRY).toBe('1')
    expect(env.DO_NOT_TRACK).toBe('1')
    expect(env.SSH_AUTH_SOCK).toBeUndefined()
    expect(env.SSH_AGENT_PID).toBeUndefined()
    expect(env.GITLAB_TOKEN).toBeUndefined()
    expect(env.XDG_STATE_HOME).toBe('/home/me/.state')
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/run/user/1000/bus')
    expect(env.DOCKER_SANDBOXES_ROOT_SIZE).toBe('8g')
    expect(env.HOME).toBe('/home/me')
  })

  test.skipIf(process.platform === 'win32')(
    'a real child (a fake sbx binary) gets that environment',
    async () => {
      const dir = scratchDir('adea-sbx-bin-')
      const bin = join(dir, 'sbx')
      writeFileSync(bin, '#!/bin/sh\necho "args=$*"\nenv\n')
      chmodSync(bin, 0o755)
      const run = createSbxRunner({ ...facts, env: { ...facts.env, PATH: dir } })
      const result = await run(['ls', '--json'])
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('args=ls --json')
      expect(result.stdout).toContain('SBX_NO_TELEMETRY=1')
      expect(result.stdout).not.toContain('SSH_AUTH_SOCK')
      expect(result.stdout).not.toContain('glpat-secret')
    }
  )
})

describe('device answers (sbx 0.55.0) and the Dev view seams', () => {
  test('sbx ls --json as a device prints it: name, status, and detached only when true', () => {
    const listing = JSON.stringify([
      {
        name: 'adea-a',
        id: 'x1',
        agent: 'shell',
        status: 'running',
        last_used_at: '2026-12-07T03:00:00Z',
        mounts: [{ target: '/run/sandbox/source' }],
        workspaces: ['/base'],
        created_at: '2026-12-07T02:00:00Z',
        detached: true,
      },
      { name: 'adea-b', id: 'x2', agent: 'shell', status: 'stopped', workspaces: [] },
    ])
    expect(parseSbxList(listing)).toEqual([
      { name: 'adea-a', state: 'running' },
      { name: 'adea-b', state: 'stopped' },
    ])
  })

  test('each terminal gets its own pane running bash under the wrapper; gone terminals are forgotten', async () => {
    const { made, sbx, store, base } = provider()
    const context = await made.prepare(request(base))
    const name = sandboxName('session-1')
    const wrapper = {
      version: 'abcdef0123456789',
      init: '# init\n',
      prLookup: '# pr\n',
      key: '0123456789abcdef0123456789abcdef',
      promptMode: 'adea' as const,
    }
    const first = await made.claimPane(context, 'terminal-1', [], wrapper)
    const keyFile = `/home/agent/.adea/shell/keys/${first.pane}`
    const dir = '/home/agent/.adea/shell/abcdef0123456789'
    expect(first.wrapped).toBe(true)
    expect(first.args).toEqual([
      'exec',
      '-it',
      '-e',
      'TERM=xterm-256color',
      '-e',
      'COLORTERM=truecolor',
      '-e',
      'TERM_PROGRAM=Adea',
      '-w',
      base,
      '-e',
      `ADEA_SHELL_KEY_FILE=${keyFile}`,
      '-e',
      `ADEA_SHELL_HELPERS=${dir}`,
      '-e',
      'ADEA_SHELL_CACHE=/home/agent/.adea/shell/cache',
      '-e',
      'ADEA_PROMPT_MODE=adea',
      '-e',
      'ADEA_SHELL_LOGIN=1',
      '-e',
      'ADEA_SHELL_BANNER_NOWRAP=1',
      '-e',
      'ADEA_SHELL_COLORS=1',
      name,
      'bash',
      '--init-file',
      `${dir}/bash/init.bash`,
      '-i',
    ])
    expect(sbx.sandboxes.get(name)!.wrapper).toEqual({
      version: wrapper.version,
      key: wrapper.key,
      pane: first.pane,
    })
    // terminal-1 still runs: a second terminal gets its own pane.
    const second = await made.claimPane(context, 'terminal-2', ['terminal-1'], wrapper)
    expect(second.pane).not.toBe(first.pane)
    // Both terminals are gone: their panes are forgotten, and the next terminal starts fresh.
    const third = await made.claimPane(context, 'terminal-3', [])
    expect(third.wrapped).toBe(false)
    expect(store.get('session-1')?.paneTerminals).toEqual({ 'terminal-3': third.pane })
    expect(store.get('session-1')?.panes).toEqual([third.pane])
  })

  test('a launch line is written whole in the guest, runs once and removes itself', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-guest-launch-'))
    try {
      const env = { HOME: home, PATH: process.env.PATH! }
      let cut = false
      const { made, base } = provider({
        guest: (script, args, stdin = '') => {
          const ran = spawnSync('sh', ['-c', script, 'sh', ...args], {
            env,
            input: cut ? stdin.slice(0, -5) : stdin,
            encoding: 'utf8',
          })
          return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr }
        },
      })
      const context = await made.prepare(request(base))
      const prompt = `- one\n- "two" $HOME 'three' \\'\n${'long '.repeat(9_000)}`
      const line = harnessCommandLine({ executable: 'printf', args: ['%s.', prompt] })
      const path = await made.writeLaunchScript(context, 'terminal-1', line)
      expect(path).toStartWith(join(home, '.adea', 'shell', 'launch'))
      expect(statSync(path).mode & 0o777).toBe(0o600)
      const ran = spawnSync('bash', ['-c', `. ${shellWord(path)}`], { env, encoding: 'utf8' })
      expect(ran.stdout).toBe(`${prompt}.`)
      expect(existsSync(path)).toBe(false)
      // A line that did not arrive whole is refused, and nothing is left to run.
      cut = true
      await expect(made.writeLaunchScript(context, 'terminal-2', line)).rejects.toMatchObject({
        code: 'context_unavailable',
      })
      expect(readdirSync(join(home, '.adea', 'shell', 'launch'))).toEqual([])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('a guest that refuses the wrapper still gets a pane, running its shell plain', async () => {
    const { made, base } = provider({ wrapperInstall: 'fails' })
    const context = await made.prepare(request(base))
    const pane = await made.claimPane(context, 'terminal-1', [], {
      version: 'abcdef0123456789',
      init: '',
      prLookup: '',
      key: '0123456789abcdef0123456789abcdef',
      promptMode: 'adea',
    })
    expect(pane.wrapped).toBe(false)
    expect(pane.args.slice(-3)).toEqual(['sh', '-c', 'exec "${SHELL:-/bin/bash}" -l'])
  })

  test('a stopped sandbox is never started by a guest read or a pane', async () => {
    const { made, sbx, base } = provider()
    const context = await made.prepare(request(base))
    sbx.daemonRestart()
    await expect(made.guestRun(context, 'true')).rejects.toMatchObject({
      code: 'context_unavailable',
    })
    expect(sbx.sandboxes.get(sandboxName('session-1'))!.state).toBe('stopped')
    const resumed = await made.resume(context)
    expect(resumed.state).toBe('stopped')
    expect(() => made.paneLaunch(resumed, 'p-1')).toThrow()
  })

  test('delete of a stopped sandbox starts it first, so its remote is back for the handoff fetch', async () => {
    const { made, sbx, base } = provider()
    const context = await made.prepare(request(base))
    const stopped = await made.stop(context)
    const before = sbx.calls.length
    await made.remove(stopped)
    const after = sbx.calls.slice(before)
    const runAt = after.findIndex((call) => call[0] === 'run')
    const rmAt = after.findIndex((call) => call[0] === 'rm')
    expect(after[runAt]).toEqual(['run', '-d', '--name', sandboxName('session-1')])
    expect(runAt).toBeLessThan(rmAt)
  })
})

// Dec 11: Codex in a sandbox opened on a blocking "Update available" box whenever Docker's kit
// was behind, which looked frozen. Updates are the person's call, so its check is off.
test("Codex's update check is turned off in the guest, above the kit's tables, once", async () => {
  const { made, sbx, base } = provider()
  await made.prepare(request(base))
  expect(
    sbx.guestScripts.find((entry) => entry.script.includes('git fetch -q "$3"'))!.script
  ).toContain(CODEX_NO_UPDATE_CHECK_LINE)
  const home = join(base, '..', 'codex-home')
  const bin = join(home, 'bin')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(home, '.codex'), { recursive: true })
  mkdirSync(bin)
  for (const tool of ['bash', 'cat', 'grep', 'mkdir', 'mv', 'touch']) {
    const executable = Bun.which(tool)
    if (!executable) throw new Error(`${tool} is required by the Codex fixture`)
    symlinkSync(executable, join(bin, tool))
  }
  const config = join(home, '.codex', 'config.toml')
  writeFileSync(config, 'model = "x"\n[model_providers.sandboxd]\nname = "s"\n')
  const run = () =>
    Bun.spawnSync(['bash', '--norc', '--noprofile', '-c', CODEX_NO_UPDATE_CHECK_LINE], {
      env: { HOME: home, PATH: bin },
    })
  // No Codex in the sandbox: nothing is written.
  expect(run().exitCode).toBe(0)
  expect(readFileSync(config, 'utf8')).toStartWith('model = "x"')
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\n')
  chmodSync(join(bin, 'codex'), 0o755)
  expect(run().exitCode).toBe(0)
  expect(run().exitCode).toBe(0)
  expect(readFileSync(config, 'utf8')).toBe(
    'check_for_update_on_startup = false\nmodel = "x"\n[model_providers.sandboxd]\nname = "s"\n'
  )
})

// Dec 11: a new session's harness opened on its folder trust prompt. The guest's folder is trusted
// for Claude Code and Codex as the sandbox is made, keeping every other key.
test('the guest trusts its working folder for Claude Code and Codex, keeping other keys', async () => {
  const { made, sbx, base } = provider()
  await made.prepare(request(base))
  expect(
    sbx.guestScripts.find((entry) => entry.script.includes('git fetch -q "$3"'))!.script
  ).toContain(GUEST_TRUST_LINES)
  const { mkdirSync, realpathSync } = await import('node:fs')
  for (const interpreter of ['node', 'python3']) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'adea-guest-trust-')))
    const home = join(root, 'home')
    const work = join(root, 'work space')
    const bin = join(root, 'bin')
    for (const dir of [join(home, '.codex'), work, bin]) mkdirSync(dir, { recursive: true })
    for (const name of ['claude', 'codex']) {
      writeFileSync(join(bin, name), '#!/bin/sh\n')
      chmodSync(join(bin, name), 0o755)
    }
    const found = Bun.which(interpreter)
    if (!found) continue
    symlinkSync(found, join(bin, interpreter))
    expect(Bun.spawnSync(['git', 'init', '-q', work]).exitCode).toBe(0)
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ userID: 'u', projects: { '/other': { allowedTools: ['x'] } } })
    )
    const config = join(home, '.codex', 'config.toml')
    writeFileSync(config, 'check_for_update_on_startup = false\nmodel = "x"\n')
    const run = () =>
      Bun.spawnSync(['bash', '--norc', '--noprofile', '-c', `set -e\n${GUEST_TRUST_LINES}`], {
        cwd: work,
        // Only the fake harnesses and the one interpreter under test, besides the system tools.
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      })
    expect(run().exitCode).toBe(0)
    expect(run().exitCode).toBe(0)
    expect(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))).toEqual({
      userID: 'u',
      projects: { '/other': { allowedTools: ['x'] }, [work]: { hasTrustDialogAccepted: true } },
    })
    // Appended once, after the kit's keys.
    expect(readFileSync(config, 'utf8')).toBe(
      `check_for_update_on_startup = false\nmodel = "x"\n\n[projects."${work}"]\ntrust_level = "trusted"\n`
    )
  }
})
