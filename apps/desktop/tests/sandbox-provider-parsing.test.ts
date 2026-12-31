// The Sandbox provider's hot output parsers: work status for a very large checkout and
// `sbx ls --json` for a machine with many sandboxes. The provider must keep the exact work
// counts, paths, error shapes, and locked-review mount proof while doing bounded work.
import { afterAll, describe, expect, test } from 'bun:test'

import { LOCKED_REVIEW_GUARANTEES } from '../../../packages/types/src/locked-review'
import { deviceFolderHostId } from '../../../packages/types/src/machine-host'
import {
  createSandboxExecutionProvider,
  parseSbxList,
  parseWorkStatus,
  sandboxName,
  type DockerSandboxesStatus,
} from '../shell/src/dev-runtime/execution/sandbox/provider'
import type { SbxResult, SbxRun } from '../shell/src/dev-runtime/execution/sandbox/sbx'
import { memorySandboxStore } from '../shell/src/dev-runtime/execution/sandbox/store'
import {
  cleanSbxScratch,
  fakeSbx,
  hostGit,
  projectId,
  repo,
  worktrees,
  type FakeOptions,
} from './sbx-fake'
import { scope } from './worktree-fixtures'

afterAll(cleanSbxScratch)

const hostId = deviceFolderHostId(scope.runtimeNodeId)
const ready: DockerSandboxesStatus = { state: 'ready', version: '0.56.0' }
const CLAUDE_KIT = 'docker.io/sbx/claude-mixin:latest'

const qualification = {
  mechanism: 'docker_sandbox_clone',
  platform: 'linux',
  arch: 'x64',
  minVersion: '0.56.0',
  guarantees: LOCKED_REVIEW_GUARANTEES,
  evidence: 'fixture',
} as const

/** `sbx ls --json` with many sandboxes and mounts, plus malformed entries around the target. */
function bigListing(target: string, targetMounts: unknown, otherReadOnly = false): string {
  const entries: unknown[] = [
    null,
    { name: 42, status: 'running', mounts: [{}] },
    { name: 'adea-broken', status: 'running', mounts: ['/bad'] },
  ]
  for (let i = 0; i < 300; i++) {
    const mounts =
      i === 150
        ? targetMounts
        : Array.from(
            { length: 40 },
            (_, j) =>
              `/other/${i}/${j}:/guest/${i}/${j}${otherReadOnly || j % 2 === 0 ? ':ro' : ''}`
          )
    entries.push({
      name: i === 150 ? target : `adea-other-${i}`,
      status: i === 150 ? 'running' : i % 2 ? 'running' : 'stopped',
      mounts,
    })
  }
  return JSON.stringify(entries)
}

function setup(
  options: FakeOptions & {
    status?: DockerSandboxesStatus
    locked?: boolean
    ls?: (name: string) => string
  } = {}
) {
  const { base } = repo()
  const sbx = fakeSbx({ guestTop: base, ...(options.guest ? { guest: options.guest } : {}) })
  const store = memorySandboxStore()
  const run: SbxRun = async (args, runOptions) => {
    if (options.ls && args[0] === 'ls')
      return { exitCode: 0, stdout: options.ls(sandboxName('session-1')), stderr: '' }
    return sbx.run(args, runOptions)
  }
  const made = createSandboxExecutionProvider({
    warm: false,
    scope,
    worktrees: worktrees(base),
    sbx: run,
    docker: async () => options.status ?? ready,
    store,
    handoffDir: `${base}/../handoff`,
    git: hostGit().run,
    freePort: async () => 43_000,
    ...(options.locked
      ? {
          claudeHome: `${base}/../claude`,
          lockedReview: {
            platform: 'linux',
            arch: 'x64',
            qualifications: [qualification],
          },
        }
      : {}),
  })
  return { made, sbx, store, base }
}

const request = (basePath: string, extra: Record<string, unknown> = {}) => ({
  sessionId: 'session-1',
  projectId,
  hostId,
  basePath,
  ...extra,
})

type OperationCounts = { slices: number; regexExecs: number }

/** Counts the string slicing and regex execution a provider operation performs. */
async function countOperations<T>(
  run: () => Promise<T>
): Promise<{ value: T; counts: OperationCounts }> {
  const counts: OperationCounts = { slices: 0, regexExecs: 0 }
  const originalSlice = Reflect.get(String.prototype, 'slice') as (
    this: string,
    start?: number,
    end?: number
  ) => string
  const originalExec = Reflect.get(RegExp.prototype, 'exec') as (
    this: RegExp,
    text: string
  ) => RegExpExecArray | null
  Reflect.set(String.prototype, 'slice', function (this: string, ...args: [number?, number?]) {
    counts.slices += 1
    return Reflect.apply(originalSlice, this, args)
  })
  Reflect.set(RegExp.prototype, 'exec', function (this: RegExp, text: string) {
    counts.regexExecs += 1
    return Reflect.apply(originalExec, this, [text])
  })
  try {
    return { value: await run(), counts }
  } finally {
    Reflect.set(String.prototype, 'slice', originalSlice)
    Reflect.set(RegExp.prototype, 'exec', originalExec)
  }
}

/** The locked review's guest lock check: proven unless a test makes it fail. */
const lockProbe =
  (answer: 'ok' | 'writable_source' | 'credential_present' | 'network_open' = 'ok') =>
  (script: string): SbxResult | undefined =>
    script.includes('ADEA_LOCK=ok')
      ? {
          exitCode: answer === 'ok' ? 0 : 3,
          stdout: `ADEA_LOCK=${answer}\n`,
          stderr: '',
        }
      : undefined

describe('work status parsing', () => {
  test('malformed, quoted, traversal, symlink-like and CRLF status answers parse identically', () => {
    expect(parseWorkStatus('garbage')).toBeUndefined()
    expect(parseWorkStatus('@@\n-1\n')).toBeUndefined()
    expect(parseWorkStatus('@@\nnot-a-number\n')).toBeUndefined()
    expect(parseWorkStatus('@@\n0\n')).toMatchObject({
      dirty: false,
      unpushed: false,
      uncommitted: 0,
      untracked: 0,
      commits: 0,
    })
    const parsed = parseWorkStatus(
      [
        ' M src/a.ts',
        '?? ../outside name',
        '?? "caf\\303\\251 symlink->target"',
        '',
        'R  old -> new',
        '?? "quote\\" path"',
        '   ',
        '@@',
        '3',
      ].join('\r\n')
    )
    expect(parsed).toEqual({
      dirty: true,
      unpushed: true,
      uncommitted: 2,
      untracked: 3,
      commits: 3,
      untrackedPaths: ['../outside name', 'café symlink->target', 'quote" path'],
      files: ['src/a.ts', '../outside name', 'café symlink->target', 'new', 'quote" path'],
    })
  })
})

describe('large provider fixtures', () => {
  test('workState counts 50k untracked paths with a bounded number of string slices', async () => {
    const { made, sbx, base } = setup()
    const context = await made.prepare(request(base))
    const files = Array.from({ length: 50_000 }, (_, i) =>
      i % 7 === 0
        ? `"caf\\303\\251 node_modules/${'x'.repeat(60)}/${i}.js"`
        : `node_modules/${'x'.repeat(80)}/${i}.js`
    )
    sbx.sandboxes.get(sandboxName('session-1'))!.untracked = files
    const { value: state, counts } = await countOperations(() => made.workState(context))
    expect(state).toMatchObject({
      dirty: true,
      unpushed: false,
      uncommitted: 0,
      untracked: 50_000,
      commits: 0,
    })
    expect(state?.files).toHaveLength(20)
    expect(counts.slices).toBeLessThanOrEqual(64)
  })

  test('status reads only the named sandbox from a large listing', async () => {
    const target = sandboxName('session-1')
    const mounts = Array.from(
      { length: 40 },
      (_, j) => `/repo/${j}:/guest/${j}${j % 3 ? '' : ':ro'}`
    )
    const { made, base } = setup({ ls: () => bigListing(target, mounts) })
    const context = await made.prepare(request(base))
    const { value: status, counts } = await countOperations(() => made.status(context))
    expect(status).toEqual({ state: 'running', lostPanes: [] })
    expect(counts.regexExecs).toBeLessThanOrEqual(80)
  })

  test('reconcile reads only listed names from a large listing', async () => {
    const target = 'adea-stale-pending'
    const { made, store, base } = setup({ ls: () => bigListing(target, []) })
    await made.prepare(request(base))
    const existing = store.get('session-1')!
    store.put({ ...existing, sessionId: 'stale', name: target, state: 'creating' })
    const { value: gone, counts } = await countOperations(() => made.reconcile())
    expect(gone).toEqual([target])
    expect(store.get('stale')).toBeUndefined()
    expect(counts.regexExecs).toBeLessThanOrEqual(100)
  })

  test('a locked review proves the named sandbox mounts from a large listing', async () => {
    const target = sandboxName('session-1')
    const { made, sbx, base, store } = setup({
      locked: true,
      ls: () => bigListing(target, ['/base:/run/sandbox/source:ro']),
      guest: lockProbe(),
    })
    const context = await made.prepare(
      request(base, { access: 'locked_read_only', kits: [CLAUDE_KIT] })
    )
    expect(context).toMatchObject({ state: 'ready', access: 'locked_read_only' })
    expect(store.get('session-1')).toMatchObject({ name: target, access: 'locked_read_only' })
    expect(sbx.calls.some((call) => call[0] === 'create')).toBe(true)
  })

  test('a locked review rejects a writable named mount even when other entries are read-only', async () => {
    const target = sandboxName('session-1')
    const { made, sbx, base, store } = setup({
      locked: true,
      ls: () => bigListing(target, ['/base:/run/sandbox/source'], true),
      guest: lockProbe(),
    })
    await expect(
      made.prepare(request(base, { access: 'locked_read_only', kits: [CLAUDE_KIT] }))
    ).rejects.toMatchObject({
      providerCode: 'lock_unproven',
      message: 'The sandbox has a writable folder from this computer.',
    })
    expect(sbx.sandboxes.has(target)).toBe(false)
    expect(store.get('session-1')).toBeUndefined()
  })
})

describe('sbx list parsing equivalence', () => {
  test('still reads every entry and reports unreadable mounts as no list', () => {
    expect(parseSbxList('not json')).toEqual([])
    expect(parseSbxList('{"sandboxes":[]}')).toEqual([])
    expect(
      parseSbxList(
        JSON.stringify([
          { name: 'adea-a', status: 'running', mounts: ['/r:/run/sandbox/source:ro'] },
          { name: 'adea-b', status: 'exited', mounts: ['/r', '/x:/y'] },
          { name: 'adea-c', status: 'created' },
        ])
      )
    ).toEqual([
      {
        name: 'adea-a',
        mounts: [{ source: '/r', target: '/run/sandbox/source', readOnly: true }],
        state: 'running',
      },
      { name: 'adea-b', state: 'stopped' },
      { name: 'adea-c', state: 'stopped' },
    ])
  })
})
