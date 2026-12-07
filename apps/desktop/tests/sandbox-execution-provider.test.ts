// The Sandbox execution provider (adea#329) against a fake `sbx`: capability states, create from
// the main checkout with the ref chosen in the guest, panes under guest tmux, a Docker Sandboxes
// restart reported as stopped (never as surviving), lifecycle through applySessionLifecycle,
// ports, mountless mode, and the environment every `sbx` child gets. Docker never runs here;
// real-device runs belong to #336.
import { afterAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SessionExecutionContext } from '../../../packages/types/src/execution-mode'
import { deviceFolderHostId, sshFolderHostId } from '../../../packages/types/src/machine-host'
import { createHostExecutionProviders } from '../shell/src/dev-runtime/execution'
import {
  classifySbxFailure,
  createSandboxExecutionProvider,
  forgeCloneUrl,
  guestBinding,
  parseSbxList,
  sandboxCapability,
  sandboxCapabilityState,
  sandboxName,
  type DockerSandboxesStatus,
  type HostGit,
} from '../shell/src/dev-runtime/execution/sandbox/provider'
import {
  createSbxRunner,
  sbxChildEnv,
  type SbxRun,
} from '../shell/src/dev-runtime/execution/sandbox/sbx'
import {
  fileSandboxStore,
  memorySandboxStore,
} from '../shell/src/dev-runtime/execution/sandbox/store'
import type { HostFacts } from '../shell/src/prerequisites/host'
import type { RepoRecord, WorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { git, scope } from './worktree-fixtures'

const scratch: string[] = []
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

const hostId = deviceFolderHostId(scope.runtimeNodeId)
const projectId = 'project-sbx'
const ready: DockerSandboxesStatus = { state: 'ready', version: '0.55.0' }

/** A main checkout with one commit and a linked worktree beside it. */
function repo(): { base: string; linked: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-sbx-')))
  scratch.push(dir)
  const base = join(dir, 'base')
  mkdirSync(base)
  git(base, ['init', '-q', '-b', 'main'])
  writeFileSync(join(base, 'README'), 'base\n')
  git(base, ['add', 'README'])
  git(base, ['commit', '-qm', 'base'])
  const linked = join(dir, 'linked')
  git(base, ['worktree', 'add', '-q', linked, '-b', 'linked'])
  return { base, linked }
}

function worktrees(
  root: string,
  layout?: 'bare_managed'
): Pick<WorktreeService, 'listRepos' | 'ensurePrimaryWorktree'> {
  const record = {
    id: 'repo-1',
    scope,
    kind: 'git',
    lifecycle: 'ready',
    canonicalRoot: root,
    projectIds: [projectId],
    remote: 'git@gitlab.example:team/app.git',
    ...(layout ? { layout } : {}),
  } as unknown as RepoRecord
  return {
    listRepos: () => [record],
    ensurePrimaryWorktree: async () => ({ canonicalRoot: root }) as never,
  }
}

type FakeOptions = {
  /** What the guest's tmux check answers. */
  tmux?: 'present' | 'blocked'
  /** The guest's clone path (G9: the host workspace path on Linux). */
  guestTop?: string
  forgeClone?: 'ok' | 'refused' | 'blocked'
}

/** A scripted `sbx`: sandboxes, their states, guest tmux sessions and published ports. */
function fakeSbx(options: FakeOptions = {}) {
  const sandboxes = new Map<
    string,
    { state: 'running' | 'stopped'; tmux: Set<string>; ports: Set<string>; dirty: boolean }
  >()
  const calls: string[][] = []
  const guestScripts: { script: string; args: string[] }[] = []
  const run: SbxRun = async (args) => {
    calls.push([...args])
    const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })
    const fail = (stderr: string, exitCode = 1) => ({ exitCode, stdout: '', stderr })
    const [verb, ...rest] = args
    if (verb === 'ls') {
      return ok(JSON.stringify([...sandboxes].map(([name, box]) => ({ name, status: box.state }))))
    }
    if (verb === 'create') {
      const name = rest[rest.indexOf('--name') + 1]!
      sandboxes.set(name, { state: 'stopped', tmux: new Set(), ports: new Set(), dirty: false })
      return ok(`created ${name}`)
    }
    if (verb === 'run') {
      const box = sandboxes.get(rest.at(-1)!)
      if (!box) return fail('no such sandbox')
      box.state = 'running'
      return ok()
    }
    if (verb === 'stop') {
      const box = sandboxes.get(rest[0]!)
      if (!box) return fail('no such sandbox')
      box.state = 'stopped'
      box.tmux.clear()
      return ok()
    }
    if (verb === 'rm') {
      sandboxes.delete(rest.at(-1)!)
      return ok()
    }
    if (verb === 'port') {
      const [action, name, spec] = rest
      const box = sandboxes.get(name!)!
      if (action === 'publish') box.ports.add(spec!)
      else box.ports.delete(spec!)
      return ok()
    }
    if (verb === 'exec') {
      const name = rest[0] === '-it' ? rest[1]! : rest[0]!
      const box = sandboxes.get(name)
      if (!box) return fail('no such sandbox')
      // Exec starts a stopped sandbox first.
      box.state = 'running'
      const command = rest.slice(rest[0] === '-it' ? 2 : 1)
      const top = options.guestTop ?? '/home/agent/workspace/base'
      if (command.join(' ') === 'git rev-parse --show-toplevel') return ok(`${top}\n`)
      if (command[0] === 'tmux') {
        box.tmux.add(command[command.indexOf('-s') + 1]!)
        return ok()
      }
      const [, , script = '', , ...scriptArgs] = command
      guestScripts.push({ script, args: scriptArgs })
      if (script.includes('/run/sandbox/source') || script.includes('git fetch -q "$4"'))
        return ok(`${'a'.repeat(40)}\n${top}\n`)
      if (script.includes('git clone')) {
        if (options.forgeClone === 'refused')
          return fail('fatal: could not read Username for https://gitlab.example', 128)
        if (options.forgeClone === 'blocked')
          return fail('fatal: unable to access: The requested URL returned error: 403', 128)
        return ok(`${'b'.repeat(40)}\n/home/agent/workspace/workspace\n`)
      }
      if (script.includes('command -v tmux'))
        return options.tmux === 'blocked'
          ? fail('E: Failed to fetch http://deb.debian.org/debian 403 Forbidden', 1)
          : ok()
      if (script.includes('tmux ls')) return ok([...box.tmux].join('\n'))
      if (script.startsWith('cd "$1" && git rev-parse --show-toplevel')) return ok(`${top}\n`)
      if (script.includes('format-patch')) return ok('Subject: [PATCH] s1\n')
      if (script.includes('git diff --cached')) return ok(box.dirty ? 'diff --git a/x b/x\n' : '')
      if (script.includes('git status --porcelain && echo'))
        return ok(box.dirty ? ' M x\n@@\n1\n' : '@@\n0\n')
      if (script.includes('ss -ltnH'))
        return ok('LISTEN 0 511 0.0.0.0:3000 0.0.0.0:*\nLISTEN 0 5 127.0.0.1:3001 0.0.0.0:*\n')
      return fail(`unexpected guest script ${script}`)
    }
    return fail(`unexpected sbx ${args.join(' ')}`)
  }
  return {
    run,
    calls,
    guestScripts,
    sandboxes,
    /** `sbx daemon restart`: every sandbox stops, guest tmux state is lost. */
    daemonRestart() {
      for (const box of sandboxes.values()) {
        box.state = 'stopped'
        box.tmux.clear()
      }
    },
  }
}

function hostGit() {
  const calls: string[][] = []
  const refs = ['refs/sandboxes/adea-other/main']
  const run: HostGit = async (args, cwd) => {
    calls.push([cwd, ...args])
    if (args[0] === 'for-each-ref') return { exitCode: 0, stdout: refs.join('\n'), stderr: '' }
    if (args[0] === 'fetch') return { exitCode: 0, stdout: '', stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  return { run, calls, refs }
}

function provider(
  options: FakeOptions & {
    status?: DockerSandboxesStatus | undefined
    layout?: 'bare_managed'
    root?: string
  } = {}
) {
  const { base, linked } = repo()
  const sbx = fakeSbx({ guestTop: base, ...options })
  const gitHost = hostGit()
  const store = memorySandboxStore()
  const handoffDir = join(base, '..', 'handoff')
  let nextPort = 41_000
  const made = createSandboxExecutionProvider({
    scope,
    worktrees: worktrees(options.root === 'linked' ? linked : base, options.layout),
    sbx: sbx.run,
    docker: async () => ('status' in options ? options.status : ready),
    store,
    handoffDir,
    git: gitHost.run,
    freePort: async () => nextPort++,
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
      resource: { kind: 'sandbox', sandboxId: name, name, guestPath: base },
    })
    expect(sbx.calls[0]).toEqual(['create', '--clone', '--name', name, 'shell', base])
    expect(sbx.calls[1]).toEqual(['run', '-d', '--name', name])
    const select = sbx.guestScripts.find((entry) => entry.script.includes('git fetch -q "$4"'))!
    expect(select.args).toEqual([base, 'feature/ref-a', `adea/${name}`, '/run/sandbox/source'])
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

  test('tmux blocked by the network policy is packages_blocked, and the sandbox is removed', async () => {
    const { made, sbx, store, base } = provider({ tmux: 'blocked' })
    await expect(made.prepare(request(base))).rejects.toMatchObject({
      providerCode: 'packages_blocked',
    })
    expect(sbx.calls.at(-1)).toEqual(['rm', '--force', sandboxName('session-1')])
    expect(sbx.sandboxes.size).toBe(0)
    expect(store.get('session-1')).toBeUndefined()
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

describe('panes, survival and a Docker Sandboxes restart', () => {
  test('panes run under guest tmux and reattach; a daemon restart is reported, not hidden', async () => {
    const { made, sbx, base } = provider()
    const context = await made.prepare(request(base))
    const name = sandboxName('session-1')
    const first = made.paneLaunch(context, 'pane-1')
    expect(first.args).toEqual([
      'exec',
      '-it',
      name,
      'tmux',
      'new-session',
      '-A',
      '-s',
      'pane-1',
      '-c',
      base,
    ])
    await sbx.run(first.args)
    await sbx.run(made.paneLaunch(context, 'pane-2').args)
    expect(made.paneLaunch(context, 'pane-1').tmuxSession).toBe('pane-1')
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
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-sbx-store-')))
    scratch.push(dir)
    const path = join(dir, 'sessions.json')
    const { base } = repo()
    const sbx = fakeSbx({ guestTop: base })
    const make = () =>
      createSandboxExecutionProvider({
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
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-sbx-bin-')))
      scratch.push(dir)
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
