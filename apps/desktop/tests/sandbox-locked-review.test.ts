// Locked review in the Sandbox provider (adea#452), against the scripted `sbx`: a locked session
// starts only on a qualified host, only from a read-only clone, never from a warm sandbox and
// never with the shared Claude Code folder; it is used only after the runner's mounts and the
// guest's lock check prove the lock, and it refuses saves, index changes, ports and fetching its
// branch into the project. Docker never runs here; the device run proves the runner itself.
import { afterAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { LOCKED_REVIEW_GUARANTEES } from '../../../packages/types/src/locked-review'
import { deviceFolderHostId } from '../../../packages/types/src/machine-host'
import {
  createSandboxExecutionProvider,
  parseSbxList,
  parseSbxNetworkPolicy,
  sandboxName,
  type DockerSandboxesStatus,
} from '../shell/src/dev-runtime/execution/sandbox/provider'
import { createSandboxSessions } from '../shell/src/dev-runtime/execution/sandbox/sessions'
import { memorySandboxStore } from '../shell/src/dev-runtime/execution/sandbox/store'
import {
  cleanSbxScratch,
  fakeSbx,
  hostGit,
  projectId,
  repo,
  scratchDir,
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

/** The guest's lock check: `ok` unless a test makes it find something. */
function lockProbe(
  answer: 'ok' | 'writable_source' | 'credential_present' | 'network_open' = 'ok'
) {
  return (script: string) =>
    script.includes('ADEA_LOCK=ok')
      ? {
          exitCode: answer === 'ok' ? 0 : 3,
          stdout: `ADEA_LOCK=${answer}\n`,
          stderr: '',
        }
      : undefined
}

function provider(
  options: FakeOptions & {
    qualified?: boolean
    status?: DockerSandboxesStatus
    warm?: boolean
    probe?: 'ok' | 'writable_source' | 'credential_present' | 'network_open'
  } = {}
) {
  const { base } = repo()
  const sbx = fakeSbx({ guestTop: base, guest: lockProbe(options.probe), ...options })
  const gitHost = hostGit()
  const store = memorySandboxStore()
  const claudeHome = join(scratchDir('adea-claude-'), 'claude')
  const made = createSandboxExecutionProvider({
    warm: options.warm ?? false,
    scope,
    worktrees: worktrees(base),
    sbx: sbx.run,
    docker: async () => options.status ?? ready,
    store,
    handoffDir: join(base, '..', 'handoff'),
    git: gitHost.run,
    claudeHome,
    lockedReview: {
      platform: 'linux',
      arch: 'x64',
      qualifications: options.qualified === false ? [] : [qualification],
    },
  })
  return { made, sbx, gitHost, store, base, claudeHome }
}

const locked = (basePath: string, extra: Record<string, unknown> = {}) => ({
  sessionId: 'review-1',
  projectId,
  hostId,
  basePath,
  access: 'locked_read_only' as const,
  kits: [CLAUDE_KIT],
  ...extra,
})

const name = sandboxName('review-1')

describe('starting a locked review', () => {
  test('an unqualified host refuses before sbx creates anything', async () => {
    const { made, sbx, base, store } = provider({ qualified: false })
    await expect(made.prepare(locked(base))).rejects.toMatchObject({
      code: 'unsupported_mode',
      providerCode: 'locked_unavailable',
      message: 'Locked review is not qualified on this computer yet.',
    })
    expect(sbx.calls.some((call) => call[0] === 'create')).toBe(false)
    expect(store.get('review-1')).toBeUndefined()
    expect(await made.lockedReadiness()).toMatchObject({
      state: 'unsupported',
      reason: 'not_qualified',
    })
  })

  test('an older runner, or Docker Sandboxes not ready, is not qualified either', async () => {
    const older = provider({ status: { state: 'ready', version: '0.55.0' } })
    expect(await older.made.lockedReadiness()).toMatchObject({ reason: 'not_qualified' })
    await expect(older.made.prepare(locked(older.base))).rejects.toMatchObject({
      providerCode: 'locked_unavailable',
    })
    const signedOut = provider({ status: { state: 'action_required', reason: 'sign_in' } })
    expect(await signedOut.made.lockedReadiness()).toMatchObject({
      reason: 'provider_unavailable',
    })
  })

  test('a qualified host makes a clone with no shared sign-in folder, proves the lock, and binds it', async () => {
    const { made, sbx, store, base } = provider()
    expect(await made.lockedReadiness()).toMatchObject({ state: 'ready' })
    const context = await made.prepare(locked(base))
    expect(context).toMatchObject({ state: 'ready', mode: 'sandbox', access: 'locked_read_only' })
    // The clone source is a read-only mount; no writable folder of this computer goes in.
    expect(sbx.calls[0]).toEqual([
      'create',
      '--clone',
      '--name',
      name,
      '--kit',
      CLAUDE_KIT,
      '-e',
      'GH_TOKEN=',
      '--static-mcp',
      'none',
      'shell',
      base,
    ])
    expect(sbx.calls[0]!.some((arg) => arg.includes(':/home/'))).toBe(false)
    const probe = sbx.guestScripts.find((entry) => entry.script.includes('ADEA_LOCK=ok'))!
    expect(probe.args).toEqual(['/run/sandbox/source'])
    expect(store.get('review-1')).toMatchObject({ access: 'locked_read_only', source: 'clone' })
    expect(store.get('review-1')?.claudeHome).toBeUndefined()
    expect(made.storedContext('review-1')?.access).toBe('locked_read_only')
    // A reconnect resumes the same locked session.
    expect((await made.resume(context)).access).toBe('locked_read_only')
  })

  test('a folder, worktree or forge source is refused: only a read-only clone is locked', async () => {
    for (const source of ['folder', 'worktree', 'forge']) {
      const { made, sbx, base } = provider()
      await expect(made.prepare(locked(base, { source }))).rejects.toMatchObject({
        code: 'host_read_only',
        message: 'Locked review starts from a read-only copy of the project.',
      })
      expect(sbx.calls).toEqual([])
    }
  })

  test('a writable mount, a missing source mount or no mount list removes the sandbox', async () => {
    for (const [mounts, message] of [
      [
        ['/base:/run/sandbox/source:ro', '/home/me/notes:/notes'],
        'The sandbox has a writable folder from this computer.',
      ],
      [[], 'The project is not mounted read-only in the sandbox.'],
      [null, 'Docker Sandboxes did not list the sandbox mounts, so the lock is not proven.'],
    ] as const) {
      const { made, sbx, gitHost, base, store } = provider({ mounts })
      await expect(made.prepare(locked(base))).rejects.toMatchObject({
        code: 'host_read_only',
        providerCode: 'lock_unproven',
        message,
      })
      // Never handed out unlocked: removed, and the refs sbx left in the project cleaned.
      expect(sbx.sandboxes.has(name)).toBe(false)
      expect(sbx.calls).toContainEqual(['rm', '--force', name])
      expect(gitHost.calls).toContainEqual([base, 'remote', 'remove', `sandbox-${name}`])
      expect(store.get('review-1')).toBeUndefined()
    }
  })

  test('every host but its model provider is denied, for this sandbox only, before it is used', async () => {
    const { made, sbx, base } = provider()
    await made.prepare(locked(base))
    expect(sbx.calls).toContainEqual([
      'policy',
      'deny',
      'network',
      '--sandbox',
      name,
      '**.github.com:443,mcp-proxy.anthropic.com:443',
    ])
    const denied = sbx.calls.findIndex((call) => call[1] === 'deny')
    const probed = sbx.calls.findIndex((call) => call.some((arg) => arg.includes('ADEA_LOCK=ok')))
    expect(denied).toBeGreaterThan(-1)
    expect(probed).toBeGreaterThan(denied)
  })

  test('a network that cannot be locked removes the sandbox', async () => {
    for (const [options, message] of [
      [
        { allowed: null },
        'Docker Sandboxes did not list its network policy, so the lock is not proven.',
      ],
      [{ allowed: ['**'] }, 'The sandbox can reach more than its model provider.'],
      [{ denies: 'refused' }, 'The sandbox can reach more than its model provider.'],
      [{ denies: 'ignored' }, 'The sandbox can reach more than its model provider.'],
      [{ probe: 'network_open' }, 'The sandbox can reach more than its model provider.'],
    ] as const) {
      const { made, sbx, base, store } = provider(options)
      await expect(made.prepare(locked(base))).rejects.toMatchObject({
        providerCode: 'lock_unproven',
        message,
      })
      expect(sbx.sandboxes.has(name)).toBe(false)
      expect(store.get('review-1')).toBeUndefined()
    }
  })

  test('a restart locks again, and stops a sandbox that no longer passes', async () => {
    const allowed = ['api.anthropic.com:443']
    const { made, sbx, base } = provider({ allowed })
    const context = await made.stop(await made.prepare(locked(base)))
    allowed.push('new.example:443')
    const again = await made.restart(context)
    expect(again.state).toBe('ready')
    expect(sbx.calls).toContainEqual([
      'policy',
      'deny',
      'network',
      '--sandbox',
      name,
      'new.example:443',
    ])
    const stopped = await made.stop(again)
    allowed.push('**')
    await expect(made.restart(stopped)).rejects.toMatchObject({ providerCode: 'lock_unproven' })
    expect(sbx.sandboxes.get(name)?.state).toBe('stopped')
  })

  test('a guest that can write the source or sees a credential is removed', async () => {
    for (const [probe, message] of [
      ['writable_source', 'The project can be written from inside the sandbox.'],
      ['credential_present', 'The sandbox can see a credential from this computer.'],
    ] as const) {
      const { made, sbx, base } = provider({ probe })
      await expect(made.prepare(locked(base))).rejects.toMatchObject({
        providerCode: 'lock_unproven',
        message,
      })
      expect(sbx.sandboxes.has(name)).toBe(false)
    }
  })

  test('a warm sandbox is never claimed for a locked review, and none is made after it', async () => {
    const { made, sbx, base, store } = provider({ warm: true })
    await made.prewarmProject({ projectId, source: 'clone', kits: [CLAUDE_KIT] })
    const warmName = [...sbx.sandboxes.keys()][0]!
    expect(warmName).toStartWith('adea-warm-')
    const context = await made.prepare(locked(base))
    expect(context.resource).toMatchObject({ sandboxId: name })
    expect(sbx.calls.filter((call) => call[0] === 'create')).toHaveLength(2)
    expect(store.get('review-1')?.name).toBe(name)
    expect([...sbx.sandboxes.keys()].toSorted()).toEqual([name, warmName].toSorted())
  })
})

describe('inside a locked review', () => {
  test('saves, index changes, ports and previews are refused with their reasons', async () => {
    const { made, sbx, base } = provider()
    const context = await made.prepare(locked(base))
    const calls = sbx.calls.length
    await expect(
      made.saveGuestFile(context, {
        expectedGeneration: context.generation,
        worktreeId: 'wt',
        path: 'README',
        expectedIdentity: {} as never,
        contentBase64: '',
        eolPolicy: 'preserve',
      })
    ).rejects.toMatchObject({ code: 'host_read_only', message: 'Locked review cannot edit files.' })
    await expect(
      made.changeGuestIndex(context, { expectedGeneration: context.generation } as never)
    ).rejects.toMatchObject({ message: 'Locked review cannot stage changes.' })
    await expect(made.publishPort(context, 3000)).rejects.toMatchObject({
      message: 'Locked review cannot open ports.',
    })
    await expect(
      made.openPreview(context, {} as never, new AbortController().signal)
    ).rejects.toMatchObject({ message: 'Locked review cannot open ports.' })
    // Nothing reached the guest or published a port.
    expect(sbx.calls.length).toBe(calls)
  })

  test('a context that drops the lock is not this session', async () => {
    const { made, base } = provider()
    const context = await made.prepare(locked(base))
    const { access: _dropped, ...unlocked } = context
    await expect(made.guestRun(unlocked, 'true')).rejects.toThrow(
      "a session's access cannot change"
    )
    await expect(made.publishPort(unlocked, 3000)).rejects.toMatchObject({
      message: 'Locked review cannot open ports.',
    })
  })

  test('asking again with write access is a new launch, never this session opened up', async () => {
    const { made, base } = provider()
    await made.prepare(locked(base))
    await expect(made.prepare(locked(base, { access: 'write' }))).rejects.toMatchObject({
      message: 'Start a new session to make changes.',
    })
    expect((await made.prepare(locked(base))).access).toBe('locked_read_only')
  })

  test('delete fetches nothing into the project', async () => {
    const { made, gitHost, base } = provider()
    const context = await made.prepare(locked(base))
    await made.remove(context)
    expect(gitHost.calls.some(([, verb]) => verb === 'fetch')).toBe(false)
  })
})

test('sbx mount lists are read as given; an unreadable entry is no list', () => {
  const [entry] = parseSbxList(
    JSON.stringify([
      {
        name: 'adea-a',
        status: 'running',
        mounts: [{ source: '/repo', target: '/run/sandbox/source', read_only: true }],
      },
    ])
  )
  expect(entry?.mounts).toEqual([
    { source: '/repo', target: '/run/sandbox/source', readOnly: true },
  ])
  // sbx 0.56 lists each mount as text; no `:ro` is writable, and a drive letter is no separator.
  const [text] = parseSbxList(
    JSON.stringify([
      {
        name: 'adea-d',
        status: 'running',
        mounts: ['/repo:/run/sandbox/source:ro', '/home/me/a b:/notes', 'C:\\work\\r:/w:ro'],
      },
    ])
  )
  expect(text?.mounts).toEqual([
    { source: '/repo', target: '/run/sandbox/source', readOnly: true },
    { source: '/home/me/a b', target: '/notes', readOnly: false },
    { source: 'C:\\work\\r', target: '/w', readOnly: true },
  ])
  const [odd] = parseSbxList(
    JSON.stringify([{ name: 'adea-e', status: 'running', mounts: ['/repo'] }])
  )
  expect(odd?.mounts).toBeUndefined()
  const [bad] = parseSbxList(JSON.stringify([{ name: 'adea-b', status: 'running', mounts: [{}] }]))
  expect(bad?.mounts).toBeUndefined()
  const [none] = parseSbxList(JSON.stringify([{ name: 'adea-c', status: 'running' }]))
  expect(none?.mounts).toBeUndefined()
})

test('the network policy is read whole or not at all', () => {
  const rule = {
    scope: 'global',
    resource_type: 'network',
    decision: 'allow',
    resources: ['a.example:443', '**.b.example:443'],
    status: 'active',
  }
  const read = (...rules: unknown[]) => parseSbxNetworkPolicy(JSON.stringify({ rules }))
  expect(
    read(
      rule,
      { ...rule, decision: 'deny', resources: ['c.example'], scope: 'sandbox:adea-a' },
      { ...rule, decision: 'deny', resources: ['off.example'], status: 'disabled' },
      { ...rule, resource_type: 'filesystem' }
    )
  ).toEqual([
    { decision: 'allow', resource: 'a.example:443' },
    { decision: 'allow', resource: '**.b.example:443' },
    { decision: 'deny', resource: 'c.example', sandbox: 'adea-a' },
  ])
  expect(read({ ...rule, decision: 'ask' })).toBeUndefined()
  expect(read({ ...rule, resources: 'a.example' })).toBeUndefined()
  expect(parseSbxNetworkPolicy('[]')).toBeUndefined()
  expect(parseSbxNetworkPolicy('no policy')).toBeUndefined()
})

describe('the Dev view sessions service', () => {
  function sessionsFor(qualified: boolean) {
    const made = provider({ qualified })
    const session = {
      id: 'review-1',
      projectId,
      worktreeId: 'worktree-primary',
      executionMode: 'sandbox',
      access: 'locked_read_only' as const,
    }
    const sessions = createSandboxSessions({
      provider: made.made,
      hostId,
      session: (id) => (id === session.id ? session : undefined),
      basePath: () => made.base,
      sbxExecutable: () => '/opt/sbx/bin/sbx',
      platform: 'linux',
      // New sandboxes mount the folder; a locked review still starts from a read-only clone.
      source: () => 'folder',
      kits: () => [CLAUDE_KIT],
    })
    return { ...made, sessions, session }
  }

  test('a locked start asks the host for the lock first', async () => {
    const unqualified = sessionsFor(false)
    await expect(unqualified.sessions.assertReady()).resolves.toBeUndefined()
    await expect(unqualified.sessions.assertReady('locked_read_only')).rejects.toMatchObject({
      code: 'unsupported_capability',
      message: 'Locked review is not qualified on this computer yet.',
    })
    await expect(
      sessionsFor(true).sessions.assertReady('locked_read_only')
    ).resolves.toBeUndefined()
  })

  test("a locked session starts as a locked clone, whatever the machine's source setting", async () => {
    const { sessions, session, sbx, store } = sessionsFor(true)
    sessions.start(session)
    await sessions.settled(session.id)
    expect(sbx.calls[0]?.slice(0, 2)).toEqual(['create', '--clone'])
    expect(store.get('review-1')).toMatchObject({ access: 'locked_read_only', source: 'clone' })
  })
})
