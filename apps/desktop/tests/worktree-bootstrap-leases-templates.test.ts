// Approved argv bootstrap, lease lifecycle, and the dependency-template cache
// (including the measured 50k-file CoW materialization fixture).
import { afterAll, describe, expect, test } from 'bun:test'
import {
  constants as fsConstants,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'

import {
  BOOTSTRAP_OUTPUT_CAP_BYTES,
  createBootstrapRunner,
  resolveBootstrapCwd,
  stepExecutableName,
  workflowDigest,
  type BootstrapApproval,
  type BootstrapWorkflow,
} from '../shell/src/dev-runtime/worktrees/bootstrap'
import { createLeaseStore } from '../shell/src/dev-runtime/worktrees/leases'
import {
  createTemplateCache,
  computeValidityDigest,
} from '../shell/src/dev-runtime/worktrees/templates'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'
import { until } from '../../../packages/dev-view/tests/until'
import { git, initRepo, scope } from './worktree-fixtures'

// Below this, a 32 MiB byte copy is cache-speed and a clone-vs-copy ratio measures only jitter:
// train cars on Nov 13 saw best-of-5 clones of 10-13 ms against byte copies of 44-47 ms.
const COW_RATIO_NOISE_FLOOR_MS = 100
// A real clone takes ~0.5-5 ms, and ~10-13 ms under train load. A 32 MiB byte copy dressed as a
// clone takes as long as the byte copy itself.
const COW_CLONE_CEILING_MS = 30

const scratchRoots: string[] = []
afterAll(() => {
  for (const dir of scratchRoots) rmSync(dir, { recursive: true, force: true })
}, 120_000)

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-blt-'))
  scratchRoots.push(dir)
  return dir
}

function worktreeFixture(dir: string) {
  const repo = initRepo(join(dir, 'repo'))
  const worktree = join(dir, 'feature')
  git(repo, ['worktree', 'add', worktree, '-b', 'feature'])
  return { repo, worktree, identity: directoryIdentity(worktree).identity }
}

function echoWorkflow(target: string): BootstrapWorkflow {
  return {
    id: 'wf-bootstrap',
    version: 1,
    steps: [
      {
        id: 'write-marker',
        argv: [
          process.execPath,
          '-e',
          `await Bun.write(${JSON.stringify(target)}, 'bootstrapped')`,
        ],
      },
    ],
  }
}

function approvalFor(workflow: BootstrapWorkflow, repoRoot: string): BootstrapApproval {
  return {
    method: 'owner_dialog',
    reference: 'consent-fixture',
    approvedAt: new Date().toISOString(),
    canonicalRepoRoot: repoRoot,
    workflowDigest: workflowDigest(workflow),
    workflowVersion: workflow.version,
    scope,
  }
}

/**
 * Longest stretch the event loop was held by this process's own synchronous work. A 1 ms timer
 * notes how late each tick is, and how much CPU time this process used meanwhile; a stretch counts
 * only as far as both passed. Wall time alone also grows when a loaded runner deschedules the
 * process, which once read as a 34 ms "block" in an 84 ms call and failed the test (adea pipeline
 * 3073085034). Lateness without CPU time is the machine, not this code.
 */
function watchEventLoopBlocks() {
  let longest = 0
  let lastWall = performance.now()
  let lastCpu = process.cpuUsage()
  const timer = setInterval(() => {
    const wall = performance.now()
    const cpu = process.cpuUsage(lastCpu)
    longest = Math.max(longest, Math.min(wall - lastWall, (cpu.user + cpu.system) / 1000))
    lastWall = wall
    lastCpu = process.cpuUsage()
  }, 1)
  return {
    stop: () => clearInterval(timer),
    longest: () => longest,
  }
}

describe('approved bootstrap', () => {
  test('runs argv steps and refuses shell command text', async () => {
    const dir = scratch()
    try {
      const { repo, worktree, identity } = worktreeFixture(dir)
      const runner = createBootstrapRunner()
      const marker = join(worktree, '.marker')
      const workflow = echoWorkflow(marker)

      // No approval: denied.
      expect(() =>
        runner.run({
          worktreeRoot: worktree,
          worktreeIdentity: identity,
          workflow,
          scope,
          canonicalRepoRoot: repo,
        })
      ).toThrow()

      // An argv-only step carrying shell-ish arguments is still argv — the
      // arguments are values, never a joined command line.
      const shellWorkflow: BootstrapWorkflow = {
        id: 'wf-shell',
        version: 1,
        steps: [{ id: 'sh', argv: ['/bin/sh', '-c', 'echo pwned > pwned.txt'] }],
      }
      expect(() =>
        runner.run({
          worktreeRoot: worktree,
          worktreeIdentity: identity,
          workflow: shellWorkflow,
          approval: approvalFor(shellWorkflow, repo),
          scope,
          canonicalRepoRoot: repo,
        })
      ).toThrow()

      const outcomes = await runner.run({
        worktreeRoot: worktree,
        worktreeIdentity: identity,
        workflow,
        approval: approvalFor(workflow, repo),
        scope,
        canonicalRepoRoot: repo,
      })
      expect(outcomes).toHaveLength(1)
      expect(outcomes[0].state).toBe('completed')
      expect(readFileSync(marker, 'utf8')).toBe('bootstrapped')
      expect(existsSync(join(worktree, 'pwned.txt'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('approval binds canonical root, digest, version, and scope', async () => {
    const dir = scratch()
    try {
      const { repo, worktree, identity } = worktreeFixture(dir)
      const runner = createBootstrapRunner()
      const workflow = echoWorkflow(join(worktree, '.marker'))
      const approval = approvalFor(workflow, repo)

      // Wrong repository root.
      await expect(
        runner.run({
          worktreeRoot: worktree,
          worktreeIdentity: identity,
          workflow,
          approval: { ...approval, canonicalRepoRoot: '/somewhere/else' },
          scope,
          canonicalRepoRoot: repo,
        })
      ).rejects.toMatchObject({ code: 'bootstrap_denied' })

      // Tampered workflow (digest mismatch).
      const tampered: BootstrapWorkflow = {
        ...workflow,
        steps: [
          { id: 'write-marker', argv: [process.execPath, '-e', 'await Bun.write("x", "x")'] },
        ],
      }
      await expect(
        runner.run({
          worktreeRoot: worktree,
          worktreeIdentity: identity,
          workflow: tampered,
          approval,
          scope,
          canonicalRepoRoot: repo,
        })
      ).rejects.toMatchObject({ code: 'bootstrap_denied' })

      // Wrong scope.
      await expect(
        runner.run({
          worktreeRoot: worktree,
          worktreeIdentity: identity,
          workflow,
          approval: {
            ...approval,
            scope: { ...scope, workspaceId: '00000000-0000-4000-8000-00000000ffff' },
          },
          scope,
          canonicalRepoRoot: repo,
        })
      ).rejects.toMatchObject({ code: 'bootstrap_denied' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('revalidates worktree identity before every step', async () => {
    const dir = scratch()
    try {
      const { repo, worktree, identity } = worktreeFixture(dir)
      const runner = createBootstrapRunner()
      // Step 1 replaces the worktree directory beneath itself; step 2 must
      // then fail the fresh identity proof instead of running inside a
      // replacement checkout.
      const swap: BootstrapWorkflow = {
        id: 'wf-swap',
        version: 1,
        steps: [
          {
            id: 'swap',
            argv: [
              process.execPath,
              '-e',
              `const fs=require('node:fs');fs.renameSync(${JSON.stringify(worktree)}, ${JSON.stringify(worktree + '-old')});fs.mkdirSync(${JSON.stringify(worktree)})`,
            ],
          },
          { id: 'after', argv: [process.execPath, '-e', 'process.exit(0)'] },
        ],
      }
      await expect(
        runner.run({
          worktreeRoot: worktree,
          worktreeIdentity: identity,
          workflow: swap,
          approval: approvalFor(swap, repo),
          scope,
          canonicalRepoRoot: repo,
        })
      ).rejects.toMatchObject({ code: 'identity_mismatch' })
      rmSync(worktree + '-old', { recursive: true, force: true })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // #33 acceptance: "Security tests cover … environment injection, output
  // limits". Both properties were enforced in bootstrap.ts but unpinned, so a
  // future refactor could widen the child environment or drop the cap without
  // a failing test.
  test('a step receives only the allowlisted environment, so host variables and loader injection never reach it', async () => {
    const dir = scratch()
    const { repo, worktree, identity } = worktreeFixture(dir)
    const observed = join(dir, 'env-observation.json')
    // Everything here is present in the PARENT process: a hostile variable, two
    // loader hooks that would execute code in the child, a cloud credential, and
    // the user's SSH agent socket. Only the explicitly allowlisted key may pass.
    const injected = {
      ADEA_HOSTILE_INJECTION: 'pwned',
      NODE_OPTIONS: '--require /tmp/evil.js',
      LD_PRELOAD: '/tmp/evil.so',
      AWS_SECRET_ACCESS_KEY: 'secret',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      ADEA_EXPLICIT_ALLOW: 'yes',
    }
    const previous = Object.fromEntries(
      Object.keys(injected).map((key) => [key, process.env[key] as string | undefined])
    )
    Object.assign(process.env, injected)
    try {
      const runner = createBootstrapRunner()
      const workflow: BootstrapWorkflow = {
        id: 'wf-env',
        version: 1,
        steps: [
          {
            id: 'observe-env',
            argv: [
              process.execPath,
              '-e',
              `await Bun.write(${JSON.stringify(observed)}, JSON.stringify({
                hostile: process.env.ADEA_HOSTILE_INJECTION ?? null,
                nodeOptions: process.env.NODE_OPTIONS ?? null,
                preload: process.env.LD_PRELOAD ?? null,
                aws: process.env.AWS_SECRET_ACCESS_KEY ?? null,
                ssh: process.env.SSH_AUTH_SOCK ?? null,
                allowed: process.env.ADEA_EXPLICIT_ALLOW ?? null,
                hasPath: (process.env.PATH ?? '').length > 0,
                hasHome: (process.env.HOME ?? '').length > 0,
              }))`,
            ],
            envAllowlistKeys: ['ADEA_EXPLICIT_ALLOW'],
          },
        ],
      }
      const outcomes = await runner.run({
        worktreeRoot: worktree,
        worktreeIdentity: identity,
        workflow,
        approval: approvalFor(workflow, repo),
        scope,
        canonicalRepoRoot: repo,
      })
      expect(outcomes[0]!.state).toBe('completed')
      expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual({
        hostile: null,
        nodeOptions: null,
        preload: null,
        aws: null,
        ssh: null,
        allowed: 'yes',
        // The base environment still reaches the step: PATH/HOME are allowed by
        // construction, not by the parent's ambient variables.
        hasPath: true,
        hasHome: true,
      })
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a step ends when its program does, and a cancel stops what that program started', async () => {
    const dir = scratch()
    const { repo, worktree, identity } = worktreeFixture(dir)
    const sleepers = join(dir, 'sleepers')
    // As `npm install` starting a daemon: the child keeps the step's output open.
    const step = (wait: boolean) => ({
      id: 'wf',
      version: 1,
      steps: [
        {
          id: 'spawns',
          argv: [
            process.execPath,
            '-e',
            `const child = Bun.spawn(['sleep', '60'], { stdout: 'inherit', stderr: 'inherit' })
             require('fs').writeFileSync(${JSON.stringify(sleepers)}, String(child.pid))
             ${wait ? 'await child.exited' : 'process.exit(0)'}`,
          ],
        },
      ],
    })
    const run = (workflow: BootstrapWorkflow, signal?: AbortSignal) =>
      createBootstrapRunner().run({
        worktreeRoot: worktree,
        worktreeIdentity: identity,
        workflow,
        approval: approvalFor(workflow, repo),
        scope,
        canonicalRepoRoot: repo,
        ...(signal ? { signal } : {}),
      })
    const childGone = () => {
      try {
        process.kill(Number(readFileSync(sleepers, 'utf8')), 0)
        return false
      } catch {
        return true
      }
    }
    expect((await run(step(false)))[0]!.state).toBe('completed')
    // A service the setup started on purpose goes on.
    expect(childGone()).toBe(false)
    process.kill(Number(readFileSync(sleepers, 'utf8')))

    rmSync(sleepers)
    const abort = new AbortController()
    const cancelled = run(step(true), abort.signal).catch((error) => error)
    await until(() => existsSync(sleepers), 'the step to start its program')
    abort.abort()
    expect(await cancelled).toMatchObject({ code: 'cancelled' })
    await until(childGone, 'the cancelled program to stop')
  })

  test('a step that floods stdout fails at the output cap instead of retaining it unbounded', async () => {
    const dir = scratch()
    const { repo, worktree, identity } = worktreeFixture(dir)
    try {
      const runner = createBootstrapRunner()
      const flood = BOOTSTRAP_OUTPUT_CAP_BYTES + 512 * 1024
      const workflow: BootstrapWorkflow = {
        id: 'wf-flood',
        version: 1,
        steps: [
          {
            id: 'flood-stdout',
            argv: [
              process.execPath,
              '-e',
              `const chunk = 'x'.repeat(64 * 1024); for (let written = 0; written < ${flood}; written += chunk.length) process.stdout.write(chunk)`,
            ],
          },
        ],
      }
      await expect(
        runner.run({
          worktreeRoot: worktree,
          worktreeIdentity: identity,
          workflow,
          approval: approvalFor(workflow, repo),
          scope,
          canonicalRepoRoot: repo,
        })
      ).rejects.toMatchObject({ code: 'bootstrap_failed' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('lease lifecycle', () => {
  test('leases that ended over a week ago make way for new ones', () => {
    const dir = scratch()
    let now = Date.now()
    const store = createLeaseStore({ dataDir: dir, clock: () => new Date(now) })
    const acquire = (worktreeId: string, ttlSeconds?: number) =>
      store.acquire({
        scope,
        worktreeId,
        worktreeGeneration: 1,
        ownerKind: 'terminal',
        ownerId: 'terminal:startup',
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
      })
    const released = acquire('wt-released')
    store.release({ scope, worktreeId: 'wt-released', leaseId: released.id })
    const stored = () =>
      JSON.parse(readFileSync(join(dir, 'dev-runtime', 'worktrees', 'leases.json'), 'utf8'))
        .records as { worktreeId: string }[]
    // One new worktree a day.
    for (let day = 1; day <= 60; day += 1) {
      now += 24 * 60 * 60_000
      acquire(`wt-${day}`)
    }
    expect(stored().length).toBeLessThanOrEqual(9)
    expect(stored().some((lease) => lease.worktreeId === 'wt-released')).toBe(false)
    expect(store.list('wt-59')[0]!.effectiveState).toBe('expired')
    // A lease that has not ended is never dropped, however quiet its owner.
    const held = acquire('wt-held', 86_400)
    now += 23 * 60 * 60_000
    acquire('wt-other')
    expect(store.list('wt-held')[0]).toMatchObject({
      effectiveState: 'suspect',
      lease: { id: held.id },
    })
    expect(store.hasLiveLeases('wt-held')).toBe(true)
  })

  test('heartbeat, suspect, expiry, release, and the destructive gate', () => {
    const dir = scratch()
    try {
      let now = Date.now()
      const clock = () => new Date(now)
      const store = createLeaseStore({ dataDir: dir, clock })
      const lease = store.acquire({
        scope,
        worktreeId: 'wt-1',
        worktreeGeneration: 3,
        ownerKind: 'terminal',
        ownerId: 'terminal:startup',
      })
      expect(lease.state).toBe('active')
      expect(store.hasLiveLeases('wt-1')).toBe(true)

      // 20s: within the 45s suspect window.
      now += 20_000
      expect(store.heartbeat({ scope, worktreeId: 'wt-1', leaseId: lease.id }).effectiveState).toBe(
        'active'
      )

      // 50s without heartbeat: suspect.
      now += 50_000
      expect(store.list('wt-1')[0].effectiveState).toBe('suspect')
      expect(store.hasLiveLeases('wt-1')).toBe(true)

      // Suspect counts as live: hasLiveLeases stays true (asserted above), and
      // the store itself never deletes. Reconciliation is the explicit
      // owner-gone proof step destructive cleanup must run first.
      const reconciledAtSuspect = store.reconcileExpired({
        scope,
        worktreeId: 'wt-1',
        leaseId: lease.id,
      })
      expect(reconciledAtSuspect.state).toBe('expired')

      // Expiry (long past) → expired in projection, never silently deleted.
      now += 10_000_000
      expect(store.list('wt-1')[0].effectiveState).toBe('expired')
      expect(store.hasLiveLeases('wt-1')).toBe(false)

      // Destructive cleanup proceeds only through explicit reconciliation.
      const reconciled = store.reconcileExpired({ scope, worktreeId: 'wt-1', leaseId: lease.id })
      expect(reconciled.state).toBe('expired')

      // Release by the owner.
      const second = store.acquire({
        scope,
        worktreeId: 'wt-1',
        worktreeGeneration: 3,
        ownerKind: 'harness',
        ownerId: 'harness:1',
      })
      expect(store.release({ scope, worktreeId: 'wt-1', leaseId: second.id }).state).toBe(
        'released'
      )

      // Cross-scope reads are not found.
      expect(() =>
        store.heartbeat({
          scope: { ...scope, workspaceId: '00000000-0000-4000-8000-00000000ffff' },
          worktreeId: 'wt-1',
          leaseId: second.id,
        })
      ).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('dependency-template cache', () => {
  const components = {
    packageManager: 'bun',
    lockfiles: { 'bun.lock': 'a'.repeat(64) },
    manifests: { 'package.json': 'b'.repeat(64) },
    configDigests: { bunfig: 'c'.repeat(64) },
  }

  test('promotion is approved, locked per project, immutable, and digest-validated', async () => {
    const dir = scratch()
    try {
      const cache = createTemplateCache({ dataDir: dir })
      expect(cache.status(scope, 'proj')).toEqual({ state: 'absent' })

      // Unapproved build refused.
      await expect(
        cache.beginBuild({
          scope,
          projectId: 'proj',
          components,
          approval: { method: '', reference: '' },
        })
      ).rejects.toMatchObject({ code: 'unauthorized' })

      const build = await cache.beginBuild({
        scope,
        projectId: 'proj',
        components,
        approval: { method: 'owner_setting', reference: 'r' },
      })
      // One build at a time per project.
      await expect(
        cache.beginBuild({
          scope,
          projectId: 'proj',
          components,
          approval: { method: 'owner_setting', reference: 'r' },
        })
      ).rejects.toMatchObject({ code: 'invalid_state' })

      mkdirSync(join(build.stagingDir, '.bin'), { recursive: true })
      writeFileSync(join(build.stagingDir, '.bin', 'dep-1.mjs'), 'console.log(1)\n')
      mkdirSync(join(build.stagingDir, 'nested'), { recursive: true })
      writeFileSync(join(build.stagingDir, 'nested', 'dep-2.mjs'), 'console.log(2)\n')
      const promoted = await build.commit()
      expect(promoted.state).toBe('ready')
      expect(promoted.fileCount).toBe(2)

      // Status reflects the promoted template; validity digest binds inputs.
      expect(cache.status(scope, 'proj')).toMatchObject({ state: 'ready' })
      const digest = computeValidityDigest(components)
      const drifted = computeValidityDigest({ ...components, packageManager: 'pnpm' })
      expect(digest).not.toBe(drifted)

      // Cross-scope reads stay absent.
      expect(
        cache.status({ ...scope, workspaceId: '00000000-0000-4000-8000-00000000ffff' }, 'proj')
      ).toEqual({ state: 'absent' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the event-loop probe sees a synchronous block and ignores an idle wait', async () => {
    const busy = watchEventLoopBlocks()
    // A real synchronous block: this process burns 60 ms of its own CPU time, however long a
    // loaded machine takes to give it that much, so wall time and CPU time both pass.
    const before = process.cpuUsage()
    for (;;) {
      const used = process.cpuUsage(before)
      if ((used.user + used.system) / 1000 >= 60) break
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
    busy.stop()
    expect(busy.longest()).toBeGreaterThan(40)

    // Wall time passing while this process does no work (as when a loaded runner deschedules
    // it) is not a block of the event loop by this code.
    const idle = watchEventLoopBlocks()
    Bun.sleepSync(60)
    await new Promise((resolve) => setTimeout(resolve, 5))
    idle.stop()
    expect(idle.longest()).toBeLessThan(20)
  })

  test('materializing a large template lets the event loop turn between clones', async () => {
    const dir = scratch()
    try {
      const repo = initRepo(join(dir, 'repo'))
      const worktree = join(dir, 'feature')
      git(repo, ['worktree', 'add', worktree, '-b', 'feature'])
      const identity = directoryIdentity(worktree).identity
      const cache = createTemplateCache({ dataDir: dir })
      const build = await cache.beginBuild({
        scope,
        projectId: 'proj',
        components,
        approval: { method: 'owner_setting', reference: 'r' },
      })
      for (let dependency = 0; dependency < 60; dependency += 1) {
        const path = join(build.stagingDir, 'node_modules', `dep-${dependency}`)
        mkdirSync(path, { recursive: true })
        for (let file = 0; file < 50; file += 1) writeFileSync(join(path, `f${file}.js`), '')
      }
      await build.commit()
      const blocks = watchEventLoopBlocks()
      const started = performance.now()
      let result
      try {
        result = await cache.materialize({
          scope,
          projectId: 'proj',
          validityDigest: computeValidityDigest(components),
          worktreeRoot: worktree,
          worktreeIdentity: identity,
        })
        // One more tick, so a block that ran right up to the answer is measured too.
        await new Promise((resolve) => setTimeout(resolve, 5))
      } finally {
        blocks.stop()
      }
      const longest = blocks.longest()
      const total = performance.now() - started
      expect(result.copied).toBe(3000)
      // Before: the 3,000 clones ran as one synchronous loop, most of the whole call; the scan
      // and the content proof before them blocked for about a third of it.
      expect(longest).toBeLessThan(total / 3)
      // Before the scan and the proof were sliced: 90-140 ms in one block here; after, about 20 ms.
      expect(longest).toBeLessThan(60)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20_000)

  test('materializes via CoW clones into a proven worktree; stale digest refuses', async () => {
    const dir = scratch()
    try {
      const repo = initRepo(join(dir, 'repo'))
      const worktree = join(dir, 'feature')
      git(repo, ['worktree', 'add', worktree, '-b', 'feature'])
      const identity = directoryIdentity(worktree).identity
      const cache = createTemplateCache({ dataDir: dir })
      const build = await cache.beginBuild({
        scope,
        projectId: 'proj',
        components,
        approval: { method: 'owner_setting', reference: 'r' },
      })
      writeFileSync(join(build.stagingDir, 'dep.mjs'), 'export const x = 1\n')
      await build.commit()

      const result = await cache.materialize({
        scope,
        projectId: 'proj',
        validityDigest: computeValidityDigest(components),
        worktreeRoot: worktree,
        worktreeIdentity: identity,
      })
      expect(result.copied).toBe(1)
      expect(readFileSync(join(worktree, 'dep.mjs'), 'utf8')).toBe('export const x = 1\n')

      // Stale digest refuses (template is for a different dependency set).
      await expect(
        cache.materialize({
          scope,
          projectId: 'proj',
          validityDigest: computeValidityDigest({ ...components, packageManager: 'npm' }),
          worktreeRoot: worktree,
          worktreeIdentity: identity,
        })
      ).rejects.toMatchObject({ code: 'plan_stale' })

      // Clear removes only the template, never the worktree.
      expect(cache.clear(scope, 'proj').cleared).toBe(true)
      expect(existsSync(join(worktree, 'dep.mjs'))).toBe(true)
      expect(cache.status(scope, 'proj')).toEqual({ state: 'absent' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('materialize recomputes the content digest immediately before cloning', async () => {
    const dir = scratch()
    try {
      const repo = initRepo(join(dir, 'repo'))
      const worktree = join(dir, 'feature')
      git(repo, ['worktree', 'add', worktree, '-b', 'feature'])
      const identity = directoryIdentity(worktree).identity
      const cache = createTemplateCache({ dataDir: dir })
      const build = await cache.beginBuild({
        scope,
        projectId: 'proj',
        components,
        approval: { method: 'owner_setting', reference: 'r' },
      })
      writeFileSync(join(build.stagingDir, 'dep.mjs'), 'export const x = 1\n')
      await build.commit()

      const status = cache.status(scope, 'proj')
      if (!('templatePath' in status) || !status.templatePath) throw new Error('not promoted')
      const templateFile = join(status.templatePath, 'dep.mjs')
      // Tamper in place with the same size and a restored mtime: the
      // stat-manifest fingerprint passes, only the recomputed content digest
      // can catch this.
      const before = statSync(templateFile)
      writeFileSync(templateFile, 'export const x = 2\n')
      utimesSync(templateFile, before.atime, before.mtime)
      expect(statSync(templateFile).size).toBe(before.size)

      await expect(
        cache.materialize({
          scope,
          projectId: 'proj',
          validityDigest: computeValidityDigest(components),
          worktreeRoot: worktree,
          worktreeIdentity: identity,
        })
      ).rejects.toMatchObject({ code: 'identity_mismatch' })
      // Nothing was cloned from the tampered template.
      expect(existsSync(join(worktree, 'dep.mjs'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('templates are scoped physically and logically per account/workspace/node/project', async () => {
    const dir = scratch()
    try {
      const cache = createTemplateCache({ dataDir: dir })
      const build = await cache.beginBuild({
        scope,
        projectId: 'proj',
        components,
        approval: { method: 'owner_setting', reference: 'r' },
      })
      writeFileSync(join(build.stagingDir, 'dep.mjs'), 'export const x = 1\n')
      const promoted = await build.commit()

      // The same projectId under another workspace resolves to a different
      // physical directory and an absent record — never shared state.
      const otherScope = { ...scope, workspaceId: '00000000-0000-4000-8000-00000000ffff' }
      expect(cache.status(otherScope, 'proj')).toEqual({ state: 'absent' })
      const otherBuild = await cache.beginBuild({
        scope: otherScope,
        projectId: 'proj',
        components,
        approval: { method: 'owner_setting', reference: 'r' },
      })
      expect(otherBuild.stagingDir).not.toBe(promoted.templatePath)
      expect(otherBuild.stagingDir.startsWith(promoted.templatePath!)).toBe(false)
      // Clearing one scope's template leaves the other untouched.
      await otherBuild.abort('not needed')
      expect(cache.clear(otherScope, 'proj').cleared).toBe(false)
      expect(cache.status(scope, 'proj')).toMatchObject({ state: 'ready' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('measured acceptance fixture: 50k-file template materializes within budget', async () => {
    const dir = scratch()
    try {
      const repo = initRepo(join(dir, 'repo'))
      const worktree = join(dir, 'feature')
      git(repo, ['worktree', 'add', worktree, '-b', 'feature'])
      const identity = directoryIdentity(worktree).identity
      const cache = createTemplateCache({ dataDir: dir })
      const build = await cache.beginBuild({
        scope,
        projectId: 'proj',
        components,
        approval: { method: 'owner_setting', reference: 'r' },
      })

      for (let top = 0; top < 50; top += 1) {
        const parent = join(build.stagingDir, `pkg-${top}`)
        mkdirSync(parent, { recursive: true })
        for (let i = 0; i < 1000; i += 1) {
          writeFileSync(join(parent, `f-${i}.mjs`), `export const n = ${i}\n`)
        }
      }
      const promoted = await build.commit()
      expect(promoted.fileCount).toBe(50_000)
      const readyDir = promoted.templatePath!

      const calibDir = join(dir, 'calibration')
      mkdirSync(calibDir, { recursive: true })
      const sampleCount = 500
      const startedAt = Date.now()
      const result = await cache.materialize({
        scope,
        projectId: 'proj',
        validityDigest: computeValidityDigest(components),
        worktreeRoot: worktree,
        worktreeIdentity: identity,
      })
      const elapsedMs = Date.now() - startedAt
      expect(result.copied).toBe(50_000)
      // Measured, self-tuning budget: calibrate the machine’s demonstrated
      // per-file clone speed on a sample of the same files taken between two
      // identical calibration passes, then require the 50k materialization to
      // stay within 40x that scaled rate (floored at 60s). The wide factor
      // absorbs load bursts AND the mandated per-file safety rechecks
      // (identity, containment, swap checks add ~4-5 syscalls per file, i.e.
      // ~30x bare-clone cost on fast hosts); a stream-loop regression still
      // fails it, and the ratio test below proves CoW independently.
      const calibrate = (): number => {
        const start = Date.now()
        for (let i = 0; i < sampleCount; i += 1) {
          // No EXCL here: calibration may overwrite its own targets.
          copyFileSync(
            join(readyDir, 'pkg-0', `f-${i}.mjs`),
            join(calibDir, `c-${i}.mjs`),
            fsConstants.COPYFILE_FICLONE
          )
        }
        return Date.now() - start
      }
      void calibrate()
      const perFileMs = calibrate() / sampleCount
      const budgetMs = Math.max(60_000, perFileMs * 50_000 * 40)
      expect(elapsedMs).toBeLessThan(budgetMs)
      expect(existsSync(join(worktree, 'pkg-49', 'f-999.mjs'))).toBe(true)

      // CoW dominance, measured ratio-style so load cancels out: cloning a
      // 32 MiB file via FICLONE must beat a byte-copy of the same file by a
      // wide margin (APFS reference: ~2ms vs ~150ms).
      const large = join(readyDir, 'large.bin')
      writeFileSync(large, Buffer.alloc(32 * 1024 * 1024, 7))
      // Each timing is the best of a few runs: a CPU-starved runner can stall any single run for
      // tens of milliseconds (a train car failed here on Nov 13 at load 29-46), while the fastest
      // run still shows what the filesystem does. A byte copy never gets faster than a clone by
      // being repeated, so taking the minimum of both keeps the comparison honest.
      // Extra copies are removed between runs, untimed, so a filesystem without reflink holds
      // one spare 32 MiB copy at a time.
      const bestOf = (runs: number, target: string, once: (path: string) => void): number => {
        let best = Number.POSITIVE_INFINITY
        for (let run = 0; run < runs; run += 1) {
          const path = join(dir, run === 0 ? target : `spare-${target}`)
          const start = performance.now()
          once(path)
          best = Math.min(best, performance.now() - start)
          if (run > 0) rmSync(path, { force: true })
        }
        return best
      }
      const cloneMs = bestOf(5, 'clone.bin', (path) => {
        copyFileSync(large, path, fsConstants.COPYFILE_FICLONE | fsConstants.COPYFILE_EXCL)
      })
      // Baseline: a real byte-copy loop (the reference implementation the CoW
      // rule forbids). Plain copyFileSync would clone on APFS too.
      const byteMs = bestOf(3, 'byte.bin', (path) => {
        const inHandle = openSync(large, 'r')
        const outHandle = openSync(path, 'w', 0o644)
        try {
          const chunk = Buffer.alloc(1024 * 1024)
          for (;;) {
            const read = readSync(inHandle, chunk, 0, chunk.byteLength, null)
            if (read === 0) break
            writeSync(outHandle, chunk, 0, read)
          }
        } finally {
          closeSync(inHandle)
          closeSync(outHandle)
        }
      })
      // The clone must be byte-exact whether or not the filesystem shares extents.
      expect(readFileSync(join(dir, 'clone.bin')).equals(readFileSync(large))).toBe(true)
      // Capability gate: FICLONE is CoW only on reflink-capable filesystems
      // (APFS, btrfs, XFS, ZFS, ReFS/Dev Drive). On ext4 the flag silently
      // degrades to a full byte copy, so the dominance ratio is meaningless
      // there — record the capability instead of failing (CI Linux runners
      // are ext4).
      const cloneBlocks = statSync(join(dir, 'clone.bin')).blocks
      const sourceBlocks = statSync(large).blocks
      if (cloneBlocks >= sourceBlocks) {
        console.log('CoW dominance: filesystem did not clone (no reflink support) — ratio skipped')
      } else if (byteMs < COW_RATIO_NOISE_FLOOR_MS) {
        // A page-cached byte copy of 32 MiB can finish in ~2 ms, where scheduler jitter under
        // runner load is larger than either timing, so the ratio cannot be read. A fast baseline
        // must not hide a slow clone, though: the clone alone is held to the floor (a real
        // clone takes ~0.5-5 ms here; a 32 MiB copy dressed as a clone on a cold disk does not).
        console.log(
          `CoW dominance: byte copy took ${byteMs.toFixed(1)} ms, under the noise floor; clone held to ${COW_CLONE_CEILING_MS} ms instead`
        )
        expect(cloneMs).toBeLessThan(COW_CLONE_CEILING_MS)
      } else {
        expect(cloneMs * 3).toBeLessThan(byteMs)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)
})

// #323: once a Windows folder binds, its worktrees live under `C:\…`; a step's cwd must not read
// as an escape there, and a Windows shell path must still be recognised as a shell.
describe('bootstrap paths on Windows', () => {
  test('a step cwd under a Windows worktree stays inside it', () => {
    const root = 'C:\\Users\\me\\AppData\\Adea\\worktrees\\adea-signin'
    expect(resolveBootstrapCwd(root, '', win32)).toBe(root)
    expect(resolveBootstrapCwd(root, 'packages\\web', win32)).toBe(`${root}\\packages\\web`)
    expect(resolveBootstrapCwd(root, 'packages/web', win32)).toBe(`${root}\\packages\\web`)
    expect(() => resolveBootstrapCwd(root, '..\\other', win32)).toThrow(
      expect.objectContaining({ code: 'path_escape' })
    )
    expect(() => resolveBootstrapCwd(root, '..\\adea-signin-evil', win32)).toThrow(
      expect.objectContaining({ code: 'path_escape' })
    )
    // POSIX keeps its rules.
    expect(resolveBootstrapCwd('/w/repo', 'web', posix)).toBe('/w/repo/web')
    expect(() => resolveBootstrapCwd('/w/repo', '../repo-evil', posix)).toThrow(
      expect.objectContaining({ code: 'path_escape' })
    )
  })

  test('a Windows shell path names the shell', () => {
    expect(stepExecutableName('C:\\Program Files\\Git\\bin\\bash.exe')).toBe('bash')
    expect(stepExecutableName('C:/msys64/usr/bin/SH.EXE')).toBe('sh')
    expect(stepExecutableName('/bin/zsh')).toBe('zsh')
    expect(stepExecutableName('bun')).toBe('bun')
  })
})
