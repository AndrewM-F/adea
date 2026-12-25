import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decodeGitButlerState } from '../../../packages/types/src/dev-runtime'
import { withGitButlerSessions } from '../shell/src/gitbutler/driver'
import {
  createGitButlerHost,
  effectiveWorktrees,
  GitButlerHostError,
  readWorktreeCopyEnv,
  readExecutionModePreference,
  readWorktreeLocation,
  readWorktreesPreference,
  type WorktreesPreference,
} from '../shell/src/gitbutler/host'
import {
  createGitButlerInstaller,
  runProcess,
  type GitButlerInstaller,
} from '../shell/src/gitbutler/install'
import { planIncludeCopy } from '../shell/src/dev-runtime/worktrees/include-copy'
import { ensureWorktreeBaseDir } from '../shell/src/dev-runtime/worktrees/base-dir'
import type { AcpLaneDriver } from '../shell/src/dev-runtime/harness/acp-lane'
import { whileUnreadable } from './fs-faults'
import { writeFakeBut } from './gitbutler-fake-but'
import { git, initRepo } from './worktree-fixtures'

/** Runs what is already queued: the host settles an install over a few promise turns. */
const promisesSettled = async () => {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve))
}

const scratch: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-gitbutler-host-'))
  scratch.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const installed = {
  state: 'installed',
  version: '0.23.2',
  path: '/x/but',
  channel: 'app',
  supported: true,
} as const

function host(
  options: {
    platform?: NodeJS.Platform
    preference?: WorktreesPreference
    found?: boolean
    installer?: GitButlerInstaller
  } = {}
) {
  const dir = tempDir()
  const { binary } = writeFakeBut(dir)
  let preference = options.preference ?? 'auto'
  const h = createGitButlerHost({
    dataDir: dir,
    platform: options.platform ?? 'darwin',
    readPreference: () => preference,
    detect: async () =>
      options.found === false
        ? { state: 'missing' }
        : {
            state: 'installed',
            path: binary,
            realPath: binary,
            version: '0.23.2',
            channel: 'app',
            supported: true,
          },
    ...(options.installer ? { installer: options.installer } : {}),
    launchApp: async () => {},
  })
  return { h, dir, setPreference: (p: WorktreesPreference) => (preference = p) }
}

describe('Worktrees switch', () => {
  test('auto: OFF with GitButler installed, ON without it', () => {
    expect(effectiveWorktrees('auto', installed, 'darwin')).toBe(false)
    expect(effectiveWorktrees('auto', { state: 'missing' }, 'darwin')).toBe(true)
    // An older, unsupported GitButler can't give sessions branches, so worktrees stay on.
    expect(effectiveWorktrees('auto', { ...installed, supported: false }, 'darwin')).toBe(true)
    expect(effectiveWorktrees('on', installed, 'darwin')).toBe(true)
    expect(effectiveWorktrees('off', { state: 'missing' }, 'linux')).toBe(false)
  })

  test('Windows has no GitButler: auto stays on, an explicit off (Local) is kept', async () => {
    const unavailable = { state: 'unavailable', reason: 'unsupported_platform' } as const
    expect(effectiveWorktrees('auto', unavailable, 'win32')).toBe(true)
    expect(effectiveWorktrees('off', unavailable, 'win32')).toBe(false)
    expect(effectiveWorktrees('on', unavailable, 'win32')).toBe(true)
    const { h } = host({ platform: 'win32', preference: 'off' })
    const state = decodeGitButlerState(await h.status())
    expect(state.worktrees).toBe(false)
    expect(state.worktreesLocked).toBe(false)
    expect(state.gitbutler).toEqual({ state: 'unavailable', reason: 'unsupported_platform' })
    expect(h.gitButlerMode()).toBe(false)
    await expect(h.install()).rejects.toBeInstanceOf(GitButlerHostError)
  })

  test('the preference is read from the desktop preferences file', () => {
    const dir = tempDir()
    expect(readWorktreesPreference(dir)).toBe('auto')
    expect(readWorktreeCopyEnv(dir)).toBe(true)
    mkdirSync(join(dir, 'desktop-state'))
    writeFileSync(
      join(dir, 'desktop-state', 'preferences.json'),
      JSON.stringify({ worktrees: 'off', worktreeCopyEnv: false })
    )
    expect(readWorktreesPreference(dir)).toBe('off')
    expect(readWorktreeCopyEnv(dir)).toBe(false)
  })

  test('a chosen execution mode decides worktrees over the legacy switch; Sandbox leaves it (adea#325)', () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'desktop-state'))
    const write = (preferences: object) =>
      writeFileSync(join(dir, 'desktop-state', 'preferences.json'), JSON.stringify(preferences))
    expect(readExecutionModePreference(dir)).toBeUndefined()
    write({ worktrees: 'on', executionMode: 'local' })
    expect(readWorktreesPreference(dir)).toBe('off')
    expect(readExecutionModePreference(dir)).toBe('local')
    write({ worktrees: 'off', executionMode: 'worktree' })
    expect(readWorktreesPreference(dir)).toBe('on')
    write({ worktrees: 'off', executionMode: 'sandbox' })
    expect(readWorktreesPreference(dir)).toBe('off')
    write({ worktrees: 'auto', executionMode: 'remote' })
    expect(readWorktreesPreference(dir)).toBe('auto')
    expect(readExecutionModePreference(dir)).toBeUndefined()
  })
})

describe('GitButler host', () => {
  test('status decodes; GitButler mode guards Adea git writes', async () => {
    const { h, setPreference } = host()
    const state = decodeGitButlerState(await h.status({ refresh: true }))
    expect(state).toMatchObject({
      worktrees: false,
      worktreesLocked: false,
      consent: 'pending',
      testedVersion: '0.23.2',
    })
    expect(h.gitButlerMode()).toBe(true)
    for (const action of ['commit', 'merge'] as const)
      expect(() => h.gitWriteGuard(action, '/repo')).toThrow(GitButlerHostError)
    // Andrew Dec 10: GitButler never blocks a worktree, nor a commit inside one.
    expect(() => h.gitWriteGuard('checkout', '/repo')).not.toThrow()
    const worktree = mkdtempSync(join(tmpdir(), 'adea-gb-worktree-'))
    writeFileSync(join(worktree, '.git'), 'gitdir: /repo/.git/worktrees/w\n')
    expect(() => h.gitWriteGuard('commit', worktree)).not.toThrow()
    rmSync(worktree, { recursive: true, force: true })
    setPreference('on')
    expect(h.gitButlerMode()).toBe(false)
    expect(() => h.gitWriteGuard('commit', '/repo')).not.toThrow()
  })

  test('the state names where Install gets GitButler: Flathub on Linux, the installer on macOS', async () => {
    const linux = decodeGitButlerState(
      await host({ platform: 'linux' }).h.status({ refresh: true })
    )
    expect(linux).toMatchObject({ installSource: 'flathub', downloadMb: 86 })
    const mac = decodeGitButlerState(await host().h.status({ refresh: true }))
    expect(mac).toMatchObject({ installSource: 'installer', downloadMb: 47 })
  })

  test('worktree-mode regression: without GitButler nothing is guarded or wrapped', async () => {
    const { h } = host({ found: false })
    const state = await h.status({ refresh: true })
    expect(state.worktrees).toBe(true)
    expect(h.gitButlerMode()).toBe(false)
    expect(() => h.gitWriteGuard('checkout', '/repo')).not.toThrow()
  })

  test('consent is persisted', async () => {
    const { h, dir } = host({ found: false })
    expect((await h.setConsent('skipped')).consent).toBe('skipped')
    expect(JSON.parse(readFileSync(join(dir, 'gitbutler', 'state.json'), 'utf8'))).toEqual({
      consent: 'skipped',
    })
  })

  test('an answer is not replaced while it cannot be read, and Install is not left running', async () => {
    const { h, dir } = host({ found: false })
    const path = join(dir, 'gitbutler', 'state.json')
    mkdirSync(join(dir, 'gitbutler'), { recursive: true })
    const saved = '{"consent":"skipped","metrics":"off"}'
    writeFileSync(path, saved)
    await whileUnreadable(path, async () => {
      await expect(h.setConsent('accepted')).rejects.toThrow('EIO')
      await expect(h.install()).rejects.toThrow('EIO')
      expect((await h.status()).install).toEqual({ state: 'idle' })
    })
    expect(readFileSync(path, 'utf8')).toBe(saved)
  })

  test('the metrics question is asked once: Turn off runs `but config metrics disable` (#319)', async () => {
    const { h, dir } = host()
    expect(decodeGitButlerState(await h.status({ refresh: true })).metrics).toBe('pending')
    const off = decodeGitButlerState(await h.setMetrics('off'))
    expect(off.metrics).toBe('off')
    const calls = readFileSync(join(dir, 'argv.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; doNotTrack?: string })
    const disable = calls.find((call) => call.args.join(' ') === 'config metrics disable')
    // Every `but` Adea runs carries the telemetry opt-out too.
    expect(disable?.doNotTrack).toBe('1')
    expect(JSON.parse(readFileSync(join(dir, 'gitbutler', 'state.json'), 'utf8'))).toEqual({
      consent: 'pending',
      metrics: 'off',
    })
  })

  test('Keep records the answer and runs nothing; no question without a supported GitButler', async () => {
    const { h, dir } = host()
    await h.status({ refresh: true })
    expect((await h.setMetrics('kept')).metrics).toBe('kept')
    expect(() => readFileSync(join(dir, 'argv.log'), 'utf8')).toThrow()
    const missing = await host({ found: false }).h.status({ refresh: true })
    expect(missing.metrics).toBeUndefined()
  })

  test('a failed Turn off leaves the question open', async () => {
    const { h } = host()
    await h.status({ refresh: true })
    process.env.FAKE_BUT_METRICS_FAIL = '1'
    try {
      await expect(h.setMetrics('off')).rejects.toThrow(GitButlerHostError)
    } finally {
      delete process.env.FAKE_BUT_METRICS_FAIL
    }
    expect((await h.status()).metrics).toBe('pending')
  })

  test('install runs in the background and reports progress, then failure', async () => {
    let fail: (error: Error) => void = () => {}
    const installer: GitButlerInstaller = {
      info: async () => ({ version: '0.23.2', downloadMb: 47, source: 'installer' }),
      install: ({ onProgress }) =>
        new Promise((_, reject) => {
          onProgress?.({ phase: 'downloading', fraction: 0.5 })
          fail = reject
        }),
    }
    const { h } = host({ found: false, installer })
    const started = await h.install()
    expect(started.consent).toBe('accepted')
    expect((await h.status()).install).toEqual({
      state: 'installing',
      phase: 'downloading',
      percent: 50,
    })
    fail(new Error('network down'))
    await new Promise((r) => setTimeout(r, 5))
    expect((await h.status()).install).toEqual({ state: 'failed', message: 'network down' })
  })

  test('cancelling a download ends idle, not as a failed install', async () => {
    const dir = tempDir()
    // The real installer over a request that ends only when its signal aborts, as `fetch` does.
    const installer = createGitButlerInstaller({
      root: join(dir, 'tools', 'gitbutler'),
      platform: 'darwin',
      arch: 'arm64',
      locate: async () => undefined,
      fetch: (_url, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
        }),
    })
    const { h } = host({ found: false, installer })
    await h.install()
    await h.cancelInstall()
    await promisesSettled()
    expect((await h.status()).install).toEqual({ state: 'idle' })
  })

  test('two installs asked for at once start one, and Cancel stops it', async () => {
    const signals: AbortSignal[] = []
    const installer: GitButlerInstaller = {
      info: async () => ({ version: '0.23.2', downloadMb: 47, source: 'installer' }),
      install: ({ signal }) => {
        signals.push(signal!)
        return new Promise((_, reject) =>
          signal!.addEventListener('abort', () => reject(signal!.reason))
        )
      },
    }
    const { h } = host({ found: false, installer })
    await Promise.all([h.install(), h.install()])
    expect(signals).toHaveLength(1)
    await h.cancelInstall()
    expect(signals[0]!.aborted).toBe(true)
  })

  test('a failed install is forgotten once GitButler is there', async () => {
    let found = false
    const dir = tempDir()
    const h = createGitButlerHost({
      dataDir: dir,
      platform: 'darwin',
      detectTtlMs: 0,
      readPreference: () => 'auto',
      detect: async () =>
        found ? { ...installed, realPath: installed.path } : { state: 'missing' },
      installer: {
        info: async () => ({ version: '0.23.2', downloadMb: 47, source: 'installer' }),
        install: async () => {
          throw new Error('network down')
        },
      },
    })
    await h.install()
    await promisesSettled()
    expect((await h.status()).install).toEqual({ state: 'failed', message: 'network down' })
    // The person installs it by hand.
    found = true
    expect((await h.status()).install).toEqual({ state: 'idle' })
  })

  test('cancelling a download ends the install, with no failure', async () => {
    const installer = createGitButlerInstaller({
      root: tempDir(),
      platform: 'darwin',
      arch: 'arm64',
      locate: async () => undefined,
      // Never answers, and fails as fetch does when its signal aborts.
      fetch: (_url, init) =>
        new Promise((_, reject) =>
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))
        ),
    })
    const { h } = host({ found: false, installer })
    expect((await h.install()).install.state).toBe('installing')
    expect((await h.cancelInstall()).install).toEqual({ state: 'idle' })
  })

  test('a step does not start once the install was cancelled', async () => {
    const step = runProcess(process.execPath, ['--version'], {
      env: {},
      timeoutMs: 5000,
      signal: AbortSignal.abort(),
    })
    await expect(step).rejects.toMatchObject({ code: 'gitbutler_install_cancelled' })
  })
})

describe('GitButler driver wrapper', () => {
  function scriptedDriver() {
    const prompts: string[] = []
    let push: (update: unknown) => void = () => {}
    const driver: AcpLaneDriver = {
      driverId: 'test',
      driverVersion: '1',
      spawn: async () => ({ ok: true }) as never,
      close: async () => {},
      deliverPrompt: async ({ prompt }) => {
        prompts.push(prompt)
        return { ok: true } as never
      },
      subscribeUpdates: ({ onUpdate }) => {
        push = onUpdate
        return { close() {} }
      },
    }
    return { driver, prompts, emit: (u: unknown) => push(u) }
  }

  test('GitButler mode: branch per session, rule on the first prompt, commit at turn end', async () => {
    const { h, dir } = host()
    await h.status({ refresh: true })
    const { driver, prompts, emit } = scriptedDriver()
    const outcomes: unknown[] = []
    const wrapped = withGitButlerSessions(driver, {
      host: h,
      sessionTitle: () => 'Fix login',
      onOutcome: (_, o) => outcomes.push(o),
    })
    mkdirSync(join(dir, '.git'), { recursive: true })
    await wrapped.spawn({
      connectionId: 'c1',
      runtimeSessionId: 's1',
      cwd: dir,
      installation: {} as never,
    })
    // A folder that is no repository of its own is not GitButler's.
    mkdirSync(join(dir, 'plain'))
    await wrapped.spawn({
      connectionId: 'c0',
      runtimeSessionId: 's0',
      cwd: join(dir, 'plain'),
      installation: {} as never,
    })
    await wrapped.deliverPrompt!({
      connectionId: 'c0',
      processIdentity: 'p',
      harnessRunId: 'r',
      prompt: 'plain',
    })
    expect(prompts.splice(0)).toEqual(['plain'])
    const seen: unknown[] = []
    wrapped.subscribeUpdates!({
      connectionId: 'c1',
      processIdentity: 'p',
      harnessRunId: 'r',
      onUpdate: (u) => seen.push(u),
    })
    await wrapped.deliverPrompt!({
      connectionId: 'c1',
      processIdentity: 'p',
      harnessRunId: 'r',
      prompt: 'do it',
    })
    await wrapped.deliverPrompt!({
      connectionId: 'c1',
      processIdentity: 'p',
      harnessRunId: 'r',
      prompt: 'again',
    })
    expect(prompts[0]).toContain('`adea/fix-login`')
    expect(prompts[0]!.endsWith('do it')).toBe(true)
    expect(prompts[1]).toBe('again')
    expect(h.sessions.branchOf('s1')?.branch).toBe('adea/fix-login')
    // Only a completed edit claims its path (session-branches.ts); a read or failed call does not.
    emit({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'edit-1',
      kind: 'edit',
      status: 'completed',
      rawInput: { file_path: join(dir, 'new.txt') },
    })
    emit({ sessionUpdate: 'prompt_response' })
    // The turn-end commit runs the fake `but` as a child process, so wait for its outcome rather
    // than a fixed delay that a loaded runner can outlast.
    for (let waited = 0; outcomes.length === 0 && waited < 4_000; waited += 50)
      await new Promise((r) => setTimeout(r, 50))
    expect(seen).toHaveLength(2)
    // The fake `but` reports `new.txt` uncommitted (real 0.23.2 fixture), so it lands on the branch.
    expect(outcomes).toContainEqual(
      expect.objectContaining({ kind: 'committed', branch: 'adea/fix-login', paths: ['new.txt'] })
    )
    expect((await h.status()).sessionBranches).toEqual([
      { sessionId: 's1', branch: 'adea/fix-login' },
    ])
    // Kept for the session's next start of the app.
    expect(JSON.parse(readFileSync(join(dir, 'gitbutler', 'sessions.json'), 'utf8'))).toMatchObject(
      [{ sessionId: 's1', branch: 'adea/fix-login' }]
    )
  })

  test('closing a GitButler-mode connection ends its session', async () => {
    const ended: string[] = []
    const { driver } = scriptedDriver()
    const wrapped = withGitButlerSessions(driver, {
      host: {
        gitButlerMode: () => true,
        sessions: { end: (id: string) => ended.push(id) } as never,
      },
    })
    await wrapped.spawn({
      connectionId: 'c1',
      runtimeSessionId: 's1',
      cwd: '/repo',
      installation: {} as never,
    })
    await wrapped.close({ connectionId: 'c1' } as never)
    await wrapped.close({ connectionId: 'c1' } as never)
    expect(ended).toEqual(['s1'])
  })

  test('worktree mode: the driver is passed through untouched', async () => {
    const { h } = host({ preference: 'on' })
    await h.status({ refresh: true })
    const { driver, prompts } = scriptedDriver()
    const wrapped = withGitButlerSessions(driver, { host: h })
    await wrapped.spawn({
      connectionId: 'c1',
      runtimeSessionId: 's1',
      cwd: '/repo',
      installation: {} as never,
    })
    await wrapped.deliverPrompt!({
      connectionId: 'c1',
      processIdentity: 'p',
      harnessRunId: 'r',
      prompt: 'do it',
    })
    expect(prompts).toEqual(['do it'])
    expect(h.sessions.list()).toEqual([])
  })
})

describe('Copy into new worktrees', () => {
  test('.env and .env.local are copied (and approved) when the setting is on', async () => {
    const dir = tempDir()
    const repo = initRepo(join(dir, 'repo'))
    writeFileSync(join(repo, '.gitignore'), '.env*\n')
    git(repo, ['add', '.gitignore'])
    git(repo, ['commit', '-qm', 'ignore env'])
    writeFileSync(join(repo, '.env'), 'A=1\n')
    writeFileSync(join(repo, '.env.local'), 'B=2\n')
    const worktree = join(dir, 'wt')
    git(repo, ['worktree', 'add', '-q', worktree, '-b', 'feature'])
    expect(await planIncludeCopy({ sourceRoot: repo, destinationRoot: worktree })).toEqual({
      ran: false,
    })
    const plan = await planIncludeCopy({
      sourceRoot: repo,
      destinationRoot: worktree,
      copyEnvFiles: true,
    })
    if ('ran' in plan) throw new Error('expected a plan')
    expect(plan.items.map((i) => i.relativePath).toSorted()).toEqual(['.env', '.env.local'])
  })
})

describe('Worktree folder', () => {
  const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
  const roots = (...canonicalRoots: string[]) => ({
    listAll: () => canonicalRoots.map((canonicalRoot) => ({ canonicalRoot, state: 'active' })),
  })

  test('the preference is read from the desktop preferences file', () => {
    const dir = tempDir()
    const project = { location: 'project', folder: '' }
    expect(readWorktreeLocation(dir)).toEqual(project)
    mkdirSync(join(dir, 'desktop-state'))
    const write = (value: unknown) =>
      writeFileSync(join(dir, 'desktop-state', 'preferences.json'), JSON.stringify(value))
    write({ worktreeFolder: 'relative/path' })
    expect(readWorktreeLocation(dir)).toEqual(project)
    // A folder saved before the location existed is a custom location.
    write({ worktreeFolder: '/Users/x/Worktrees' })
    expect(readWorktreeLocation(dir)).toEqual({ location: 'custom', folder: '/Users/x/Worktrees' })
    write({ worktreeLocation: 'home', worktreeFolder: '/Users/x/Worktrees' })
    expect(readWorktreeLocation(dir)).toEqual({ location: 'home', folder: '' })
    write({ worktreeLocation: 'custom' })
    expect(readWorktreeLocation(dir)).toEqual(project)
  })

  test('an authorized chosen folder holds <folder>/<repo>; otherwise the project folder', () => {
    const dir = tempDir()
    const projects = join(dir, 'projects')
    const repo = join(projects, 'app')
    const chosen = join(dir, 'Worktrees')
    mkdirSync(repo, { recursive: true })
    mkdirSync(chosen)
    const inProject = join(repo, '.adea', 'worktrees')
    const input = {
      scope,
      repoCanonicalRoot: repo,
      location: { location: 'custom', folder: chosen } as const,
    }
    expect(ensureWorktreeBaseDir({ ...input, roots: roots(projects, chosen) as never })).toBe(
      join(chosen, 'app')
    )
    // Not authorized: fall back to the project's own folder.
    expect(ensureWorktreeBaseDir({ ...input, roots: roots(projects) as never })).toBe(inProject)
    // Never a picked folder inside the repository itself.
    expect(
      ensureWorktreeBaseDir({
        ...input,
        location: { location: 'custom', folder: join(repo, 'wt') },
        roots: roots(projects, repo) as never,
      })
    ).toBe(inProject)
    // The repository's own parent would make `<folder>/<repo>` the repository itself.
    expect(
      ensureWorktreeBaseDir({
        ...input,
        location: { location: 'custom', folder: projects },
        roots: roots(projects) as never,
      })
    ).toBe(inProject)
  })
})
