import { describe, expect, test } from 'bun:test'
import {
  devOperationDecoders,
  type DevCommand,
  type DevReply,
  type Scope,
} from '@adea-ai/types/dev-runtime'

import {
  addProjectFolder,
  archiveWorktree,
  baseNotUpdatedNote,
  projectFolderLinkedNote,
  commitWorktreeCleanup,
  createSessionOn,
  createWorktree,
  keepWorktreeListed,
  openWorktreeExternally,
  planWorktreeCleanup,
  renameWorktree,
  unbindProject,
} from '../src/sidebar/dev-nav-actions'
import {
  listDevHarnessRuns,
  listDevLocations,
  listDevPeers,
  listDevProjectFolders,
  listDevTerminals,
  listDevWorktrees,
  readDevDiffSummaries,
} from '../src/sidebar/dev-nav-runtime'
import { sleepCandidateFor } from '../src/sleep/sleep-planner'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function runtime(respond: (command: DevCommand) => unknown) {
  const commands: DevCommand[] = []
  return {
    commands,
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const value = respond(command)
      if (value instanceof Error)
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: false,
          error: {
            code: (value as Error & { code?: string }).code ?? 'invalid_state',
            retryable: false,
            message: value.message,
            observedAt: '2026-10-06T00:00:00.000Z',
          },
        }
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
      } as DevReply
    },
  }
}

const record = {
  id: 'wt-1',
  projectId: 'p',
  kind: 'managed' as const,
  repoId: 'repo-1',
  generation: 4,
  version: 7,
  rootIdentity: { mtimeNs: '1', size: '2' },
}

describe('Dev sidebar runtime reads', () => {
  test('worktrees are listed scope-wide, paged with a bound, and parsed fail-closed', async () => {
    const service = runtime((command) => {
      const body = command.body as { cursor?: string }
      if (!body.cursor)
        return {
          items: [
            { id: 'wt-a', projectId: 'p', kind: 'primary', headRef: 'main', generation: 2 },
            { id: 'bad', projectId: 'p', kind: 'unknown' },
          ],
          nextCursor: 'c1',
        }
      return { items: [{ id: 'wt-b', projectId: 'p', kind: 'managed', branchRef: 'x' }] }
    })
    const worktrees = await listDevWorktrees(service, scope)
    expect(worktrees?.map((item) => [item.id, item.kind])).toEqual([
      ['wt-a', 'primary'],
      ['wt-b', 'managed'],
    ])
    expect(service.commands.map((command) => command.operation)).toEqual([
      'dev.worktree.list',
      'dev.worktree.list',
    ])
    expect(service.commands[0]!.body).toEqual({ archived: false, limit: 500 })
    expect(service.commands[0]!.capabilities).toEqual(['dev.worktree.read'])
  })

  test('a refused read is undefined, never an empty list', async () => {
    const service = runtime(() => new Error('missing capability'))
    expect(await listDevWorktrees(service, scope)).toBeUndefined()
    expect(await listDevHarnessRuns(service, scope)).toBeUndefined()
    expect(await readDevDiffSummaries(service, scope, ['wt'])).toBeUndefined()
  })

  test('terminals keep only id, session, worktree, state and reported agent status', async () => {
    const service = runtime(() => ({
      items: [
        {
          id: 't1',
          runtimeSessionId: 's1',
          worktreeId: 'w1',
          state: 'running',
          agentStatus: { state: 'working', app: 'pi', message: 'busy', extra: 1 },
          scope: {},
          extra: true,
        },
        { id: 't2', runtimeSessionId: 's2', state: 'running' },
        { id: 7, runtimeSessionId: 's3', state: 'running' },
      ],
    }))
    expect(await listDevTerminals(service, scope)).toEqual([
      {
        id: 't1',
        runtimeSessionId: 's1',
        state: 'running',
        worktreeId: 'w1',
        agentStatus: { state: 'working', app: 'pi', message: 'busy' },
      },
      { id: 't2', runtimeSessionId: 's2', state: 'running' },
    ])
    expect(
      await listDevTerminals(
        runtime(() => new Error('refused')),
        scope
      )
    ).toBeUndefined()
  })

  test('a run held by a question alone waits for a reply, not an approval', async () => {
    const pendingQuestion = { prompt: 'Which one?', requestedAt: '2026-09-19T11:59:00Z' }
    const service = runtime(() => ({
      items: [
        { runtimeSessionId: 's', state: 'awaiting_approval', pendingQuestion },
        {
          runtimeSessionId: 't',
          state: 'awaiting_approval',
          pendingQuestion,
          pendingApprovals: [{ requestId: 'r' }],
        },
      ],
    }))
    expect((await listDevHarnessRuns(service, scope))?.map((run) => run.state)).toEqual([
      'awaiting_input',
      'awaiting_approval',
    ])
  })

  test('an agent held by its own question is not offered Sleep', async () => {
    const service = runtime(() => ({
      items: [
        {
          id: 'run',
          version: 3,
          terminalId: 'term',
          runtimeSessionId: 's',
          state: 'awaiting_approval',
          reopensInTerminal: true,
          pendingQuestion: { prompt: 'Which one?', requestedAt: '2026-09-19T11:59:00Z' },
        },
      ],
    }))
    const runs = (await listDevHarnessRuns(service, scope))!
    expect(sleepCandidateFor({ id: 's', state: 'active', hasActivity: true }, runs)).toEqual({
      reason: 'The agent is waiting for your answer.',
    })
  })

  test('harness runs keep only the fields leaf status and sleep read', async () => {
    const service = runtime(() => ({
      items: [
        { id: 'r1', runtimeSessionId: 's', state: 'awaiting_input', extra: 'dropped' },
        { id: 'r2', runtimeSessionId: 's', state: 'not-a-state' },
        {
          id: 'r3',
          runtimeSessionId: 't',
          state: 'awaiting_input',
          version: 4,
          terminalId: 'term',
          nativeConversationId: 'conv-1',
          reopensInTerminal: true,
          pendingApprovals: [],
        },
        // A recorded conversation id alone is not enough: the host says whether it reopens.
        {
          id: 'r4',
          runtimeSessionId: 'u',
          state: 'awaiting_input',
          terminalId: 'term',
          nativeConversationId: 'conv-2',
        },
      ],
    }))
    expect(await listDevHarnessRuns(service, scope)).toEqual([
      { id: 'r1', runtimeSessionId: 's', state: 'awaiting_input' },
      {
        id: 'r3',
        runtimeSessionId: 't',
        state: 'awaiting_input',
        version: 4,
        terminalId: 'term',
        resumable: true,
      },
      { id: 'r4', runtimeSessionId: 'u', state: 'awaiting_input', terminalId: 'term' },
    ])
  })

  test('locations are the machines, their approved folders, and what the programs there reported', async () => {
    const service = runtime((command) => {
      if (command.operation === 'dev.machine.list')
        return {
          items: [
            { name: 'lab', hostname: 'lab', state: 'connected' },
            { name: 'odd', hostname: 'odd', state: 'not-a-state' },
          ],
        }
      if (command.operation === 'dev.machine.roots')
        return {
          items: [
            { id: 'r1', machine: 'lab', label: 'app', path: '/srv/app', runtimeSessionId: 's1' },
            { id: 'r2', machine: 'lab', label: 'docs', path: '/srv/docs', runtimeSessionId: 's2' },
            { id: 'r3', machine: 'gone', label: 'x', path: '/x', runtimeSessionId: 's3' },
          ],
        }
      return {
        items: [
          { worktreeId: 'r1', state: 'running', agentStatus: { state: 'working' } },
          {
            worktreeId: 'r1',
            state: 'running',
            agentStatus: { state: 'blocked', kind: 'permission' },
          },
          { worktreeId: 'r2', state: 'exited', agentStatus: { state: 'blocked' } },
          { worktreeId: 'r2', state: 'running' },
        ],
      }
    })
    expect(await listDevLocations(service, scope)).toEqual([
      {
        machine: 'lab',
        connection: 'connected',
        hostname: 'lab',
        roots: [
          {
            id: 'r1',
            label: 'app',
            path: '/srv/app',
            runtimeSessionId: 's1',
            status: 'needs_you',
            // What the blocked program asks for, said on hover.
            statusDetail: 'A program is waiting for your approval',
          },
          { id: 'r2', label: 'docs', path: '/srv/docs', runtimeSessionId: 's2', status: 'idle' },
        ],
      },
    ])
  })

  test('a location carries the machine as the person described it; an unknown kind is dropped', async () => {
    const service = runtime((command) =>
      command.operation === 'dev.machine.list'
        ? {
            items: [
              {
                name: 'lab',
                hostname: 'lab-01',
                state: 'connected',
                nickname: 'Studio box',
                kind: 'desktop',
              },
              { name: 'odd', hostname: 'odd', state: 'connected', kind: 'phone' },
            ],
          }
        : { items: [] }
    )
    expect(await listDevLocations(service, scope)).toMatchObject([
      { machine: 'lab', nickname: 'Studio box', kind: 'desktop', hostname: 'lab-01' },
      { machine: 'odd' },
    ])
    expect((await listDevLocations(service, scope))![1]).not.toHaveProperty('kind')
  })

  test('machines that cannot be read are undefined; terminals that fail only drop the status', async () => {
    expect(
      await listDevLocations(
        runtime(() => new Error('no machines')),
        scope
      )
    ).toBeUndefined()
    const partial = runtime((command) => {
      if (command.operation === 'dev.machine.list')
        return { items: [{ name: 'lab', hostname: 'lab', state: 'unreachable' }] }
      if (command.operation === 'dev.machine.roots')
        return {
          items: [{ id: 'r1', machine: 'lab', label: 'app', path: '/a', runtimeSessionId: 's' }],
        }
      return new Error('terminals unavailable')
    })
    expect(await listDevLocations(partial, scope)).toMatchObject([
      { machine: 'lab', connection: 'unreachable', roots: [{ id: 'r1', status: 'idle' }] },
    ])
  })

  test('with no machines the roots and the scope’s terminals are not read', async () => {
    const service = runtime(() => ({ items: [] }))
    expect(await listDevLocations(service, scope)).toEqual([])
    expect(service.commands.map((command) => command.operation)).toEqual(['dev.machine.list'])
  })

  test('diff summaries are one batch of at most fifty distinct ids; none issues no call', async () => {
    const service = runtime((command) =>
      (command.body as { worktreeIds: string[] }).worktreeIds.map((worktreeId) => ({
        worktreeId,
        added: 1,
        removed: 2,
        filesChanged: 1,
      }))
    )
    expect(await readDevDiffSummaries(service, scope, [])).toEqual(new Map())
    expect(service.commands).toHaveLength(0)
    const ids = [...Array.from({ length: 70 }, (_, index) => `wt-${index}`), 'wt-0']
    const diffs = await readDevDiffSummaries(service, scope, ids)
    expect(service.commands).toHaveLength(1)
    expect((service.commands[0]!.body as { worktreeIds: string[] }).worktreeIds).toHaveLength(50)
    expect(service.commands[0]!.resource).toBeUndefined()
    expect(diffs?.get('wt-0')).toEqual({ added: 1, removed: 2 })
  })
})

describe('Dev sidebar runtime mutations', () => {
  test('new worktree names the project, repository, base and branch with an idempotency key', async () => {
    const service = runtime(() => ({ operationId: 'wt-new' }))
    const result = await createWorktree(service, scope, {
      projectId: 'p',
      repoId: 'repo-1',
      baseRef: 'main',
      branchName: 'feature/new',
    })
    expect(result.ok).toBe(true)
    const command = service.commands[0]!
    expect(command.operation).toBe('dev.worktree.create')
    expect(command.body).toEqual({
      projectId: 'p',
      repoId: 'repo-1',
      baseRef: 'main',
      branchName: 'feature/new',
    })
    expect(command.idempotencyKey).toBeString()
    expect(command.resource).toBeUndefined()
  })

  test('rename, archive and open bind the worktree resource at its generation', async () => {
    const service = runtime(() => ({ accepted: true }))
    await renameWorktree(service, scope, record, 'New title')
    await archiveWorktree(service, scope, record)
    await openWorktreeExternally(service, scope, record)
    await openWorktreeExternally(service, scope, record, 'cursor')
    await openWorktreeExternally(service, scope, record, 'ghostty')
    const [rename, archive, open, openInEditor, openInTerminal] = service.commands
    expect(rename!.body).toEqual({ worktreeId: 'wt-1', expectedVersion: 7, title: 'New title' })
    expect(rename!.resource).toEqual({ kind: 'worktree', id: 'wt-1', generation: 4 })
    expect(archive!.body).toEqual({ worktreeId: 'wt-1', expectedGeneration: 4 })
    expect(open!.operation).toBe('dev.files.openExternal')
    expect(open!.resource).toEqual({ kind: 'workspace_root', id: 'wt-1', generation: 4 })
    expect(open!.body).toMatchObject({
      worktreeId: 'wt-1',
      path: { worktreeId: 'wt-1', relativePath: '.' },
      expectedIdentity: record.rootIdentity,
    })
    // The wire decoder refuses an empty path ("command frame was malformed" in the shell); '.' is
    // the worktree root's canonical spelling.
    expect(() => devOperationDecoders['dev.files.openExternal'].request(open!.body)).not.toThrow()
    expect(open!.body).not.toHaveProperty('applicationId')
    // A chosen editor travels as the application the shell checks against what it found installed.
    expect(openInEditor!.body).toMatchObject({ worktreeId: 'wt-1', applicationId: 'cursor' })
    // A chosen terminal app travels the same way, and opens the worktree folder itself.
    expect(openInTerminal!.body).toMatchObject({
      worktreeId: 'wt-1',
      path: { worktreeId: 'wt-1', relativePath: '.' },
      applicationId: 'ghostty',
    })
  })

  test('delete plans first, words every step, and commits the reviewed plan', async () => {
    const service = runtime((command) =>
      command.operation === 'dev.worktree.cleanupPlan'
        ? {
            id: 'plan-1',
            digest: 'a'.repeat(64),
            steps: [{ kind: 'quarantine_worktree' }, { kind: 'delete_branch' }],
            blockers: [],
            consequences: [
              {
                blocking: false,
                detail: 'the worktree folder is moved to quarantine and then removed',
                kind: 'worktree_removal',
              },
              { blocking: true, detail: 'uncommitted changes', kind: 'uncommitted_changes' },
            ],
          }
        : { cleanupJobId: 'plan-1', state: 'completed' }
    )
    const plan = await planWorktreeCleanup(service, scope, record)
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.value.steps).toEqual([
      'Move the worktree folder to quarantine',
      'Delete the worktree branch',
    ])
    // The read-only preview is carried through for the confirmation surface.
    expect(plan.value.consequences).toEqual([
      {
        blocking: false,
        detail: 'the worktree folder is moved to quarantine and then removed',
        kind: 'worktree_removal',
      },
      { blocking: true, detail: 'uncommitted changes', kind: 'uncommitted_changes' },
    ])
    const { allowedSteps } = service.commands[0]!.body as { allowedSteps: string[] }
    expect(allowedSteps).toContain('delete_branch')
    // The host refuses a teardown nobody approved, and a project has none to approve.
    expect(allowedSteps).not.toContain('run_teardown')
    await commitWorktreeCleanup(service, scope, record, plan.value)
    expect(service.commands[1]!.operation).toBe('dev.worktree.cleanupCommit')
    expect(service.commands[1]!.body).toEqual({ planId: 'plan-1', planDigest: 'a'.repeat(64) })
    expect(service.commands[1]!.resource).toEqual({ kind: 'worktree', id: 'wt-1', generation: 4 })
  })

  test('a refusal is a message, not a throw', async () => {
    const service = runtime(() => new Error('the worktree has live sessions'))
    expect(await archiveWorktree(service, scope, record)).toEqual({
      ok: false,
      message: 'the worktree has live sessions',
      code: 'invalid_state',
    })
    expect(
      await openWorktreeExternally(service, scope, { ...record, rootIdentity: undefined })
    ).toMatchObject({ ok: false })
  })

  test('an empty leaf starts a session on its worktree; unbind names the binding version', async () => {
    const service = runtime((command) =>
      command.operation === 'dev.session.create' ? { id: 'session-new' } : { id: 'p' }
    )
    expect(await createSessionOn(service, scope, 'p', record)).toEqual({
      ok: true,
      value: 'session-new',
    })
    expect(service.commands[0]!.body).toEqual({
      projectId: 'p',
      repoId: 'repo-1',
      worktreeId: 'wt-1',
    })
    await unbindProject(service, scope, 'p', 9)
    expect(service.commands[1]!.body).toEqual({ projectId: 'p', expectedVersion: 9 })
    expect(service.commands[1]!.resource).toEqual({ kind: 'project', id: 'p', generation: 9 })
  })
})

// Live evidence (Nov 28): "Remove project" deleted the cloud project and then tried the unbind, which
// the runtime refuses while a session is live, so the folder stayed bound to a project nobody could
// see and adding the folder again left the new project with no folder.
const isListed = (id: string) => id === 'kept'

describe('releasing a project and its folder', () => {
  test('a session start answers the generation and worktree its first terminal needs', async () => {
    const { startSessionOn } = await import('../src/sidebar/dev-nav-actions')
    const service = runtime(() => ({ id: 'session-new', generation: 3 }))
    expect(await startSessionOn(service, scope, 'p', record)).toEqual({
      ok: true,
      value: { id: 'session-new', generation: 3, worktreeId: 'wt-1', repoId: 'repo-1' },
    })
  })

  test('removing a project archives its live sessions before the unbind that revokes its folder', async () => {
    const { releaseProject } = await import('../src/sidebar/dev-nav-actions')
    const service = runtime((command) =>
      command.operation === 'dev.session.list'
        ? {
            items: [
              { id: 's1', generation: 2 },
              { id: 's2', generation: 1 },
            ],
          }
        : {}
    )
    expect((await releaseProject(service, scope, 'p', 4)).ok).toBe(true)
    expect(service.commands.map(({ operation, body }) => [operation, body])).toEqual([
      ['dev.session.list', { projectId: 'p', archived: false, limit: 500 }],
      ['dev.session.archive', { runtimeSessionId: 's1', expectedGeneration: 2 }],
      ['dev.session.archive', { runtimeSessionId: 's2', expectedGeneration: 1 }],
      ['dev.project.unbind', { projectId: 'p', expectedVersion: 4 }],
    ])
  })

  test('a folder an unlisted project holds is released; a listed one keeps it', async () => {
    const { releaseOrphanRoot } = await import('../src/sidebar/dev-nav-actions')
    const projects = {
      items: [
        ...Array.from({ length: 500 }, (_, i) => ({ id: 'other-' + i, version: 1, repos: [] })),
        {
          id: 'gone',
          version: 2,
          repos: [{ rootBookmarkId: 'root-1', canonicalRoot: '/code/app' }],
        },
        {
          id: 'kept',
          version: 1,
          repos: [{ rootBookmarkId: 'root-9', canonicalRoot: '/code/lib' }],
        },
      ],
    }
    const service = runtime((command) =>
      command.operation === 'dev.project.list'
        ? { items: projects.items.slice(0, (command.body as { limit?: number }).limit) }
        : command.operation === 'dev.session.list'
          ? { items: [] }
          : {}
    )

    expect(
      await releaseOrphanRoot(service, scope, {
        canonicalRoot: '/code/app',
        rootBookmarkId: 'root-1',
        isListed,
      })
    ).toEqual({ ok: true, value: undefined })
    expect(service.commands.at(-1)?.body).toEqual({ projectId: 'gone', expectedVersion: 2 })
    const held = await releaseOrphanRoot(service, scope, {
      canonicalRoot: '/code/lib',
      isListed,
      nameOf: () => 'Lib',
    })
    expect(held).toMatchObject({ ok: false, message: 'That folder is already the project Lib.' })
  })
})

describe('shared live worktree list', () => {
  test('the sidebar and both panes reading at once share one paged read', async () => {
    const { resolveWorktreeContext } = await import('../src/files/worktree-context')
    const fake = runtime(() => ({
      items: [
        {
          ...record,
          generation: 3,
          lifecycle: 'ready',
          rootIdentity: { mtimeNs: '1', size: '2' },
        },
      ],
    }))
    const service = fake as unknown as Parameters<typeof resolveWorktreeContext>[0]
    const [listed, files, sourceControl] = await Promise.all([
      listDevWorktrees(fake, scope),
      resolveWorktreeContext(service, scope, 'wt-1'),
      resolveWorktreeContext(service, scope, 'wt-1'),
    ])
    expect(
      fake.commands.filter((command) => command.operation === 'dev.worktree.list')
    ).toHaveLength(1)
    expect(listed?.map((item) => item.id)).toEqual(['wt-1'])
    expect(files?.worktreeId).toBe('wt-1')
    expect(sourceControl?.worktreeId).toBe('wt-1')
    // Nothing is kept once the read settles: the next reader reads again.
    await resolveWorktreeContext(service, scope, 'wt-1')
    expect(
      fake.commands.filter((command) => command.operation === 'dev.worktree.list')
    ).toHaveLength(2)
  })

  test('a worktree made while the list was being read is in the list read after it', async () => {
    const made = [record]
    const first = Promise.withResolvers<void>()
    const host = runtime((command) => {
      if (command.operation === 'dev.worktree.list') return { items: [...made] }
      made.push({ ...record, id: 'wt-2' })
      return { id: 'wt-2' }
    })
    let lists = 0
    const slow = {
      execute: async (command: DevCommand) => {
        const reply = await host.execute(command)
        if (command.operation === 'dev.worktree.list' && ++lists === 1) await first.promise
        return reply
      },
    }
    const polled = listDevWorktrees(slow, scope)
    await createWorktree(slow, scope, {
      projectId: 'p',
      repoId: 'repo-1',
      baseRef: 'main',
      branchName: 'adea/two',
    })
    const after = listDevWorktrees(slow, scope)
    first.resolve()
    expect((await polled)?.map((item) => item.id)).toEqual(['wt-1'])
    expect((await after)?.map((item) => item.id)).toEqual(['wt-1', 'wt-2'])
  })
})

// Feedback 2026-12-02: "There's really no need to archive a session if there's no activity; that
// will just quickly clutter the archive."
async function close(session: Record<string, unknown>, terminals: unknown[] = []) {
  const { closeSession } = await import('../src/sidebar/dev-nav-actions')
  const service = runtime((command) => {
    if (command.operation === 'dev.session.get') return session
    if (command.operation === 'dev.terminal.list') return { items: terminals }
    return {}
  })
  const result = await closeSession(service, scope, { id: 's1', generation: 1 })
  return {
    result,
    calls: service.commands.map(({ operation, body }) => [operation, body] as const),
  }
}

describe('closing a session', () => {
  test('a session with activity is archived, at its current generation', async () => {
    const { result, calls } = await close({ id: 's1', generation: 3, hasActivity: true })
    expect(result).toEqual({ ok: true, value: 'archived' })
    expect(calls).toEqual([
      ['dev.session.get', { runtimeSessionId: 's1' }],
      ['dev.session.archive', { runtimeSessionId: 's1', expectedGeneration: 3 }],
    ])
  })

  test('a session with no activity ends its idle terminals and is deleted, not archived', async () => {
    const { result, calls } = await close({ id: 's1', generation: 2, hasActivity: false }, [
      { id: 't1', generation: 4, state: 'running' },
      { id: 't2', generation: 1, state: 'exited' },
    ])
    expect(result).toEqual({ ok: true, value: 'deleted' })
    expect(calls).toEqual([
      ['dev.session.get', { runtimeSessionId: 's1' }],
      ['dev.terminal.list', { runtimeSessionId: 's1', limit: 500 }],
      [
        'dev.terminal.terminate',
        { terminalId: 't1', expectedGeneration: 4, confirmationId: 'close-t1-4' },
      ],
      ['dev.session.archive', { runtimeSessionId: 's1', expectedGeneration: 2 }],
      ['dev.session.delete', { runtimeSessionId: 's1', expectedGeneration: 2 }],
    ])
  })

  test('a session from a host that does not track activity is kept in the archive', async () => {
    const { result, calls } = await close({ id: 's1', generation: 1 })
    expect(result).toEqual({ ok: true, value: 'archived' })
    expect(calls.map(([operation]) => operation)).toEqual([
      'dev.session.get',
      'dev.session.archive',
    ])
  })

  // #336 Q18: Archive on a Sandbox session no agent was prompted in sent dev.session.archive, then
  // dev.session.delete, which removed the sandbox. Archive stops and keeps it; it never deletes.
  test('archiving a Sandbox session never deletes it, its sandbox or its worktree', async () => {
    for (const hasActivity of [false, true, undefined]) {
      const { result, calls } = await close({
        id: 's1',
        generation: 2,
        executionMode: 'sandbox',
        ...(hasActivity === undefined ? {} : { hasActivity }),
      })
      expect(result).toEqual({ ok: true, value: 'archived' })
      expect(calls).toEqual([
        ['dev.session.get', { runtimeSessionId: 's1' }],
        ['dev.session.archive', { runtimeSessionId: 's1', expectedGeneration: 2 }],
      ])
    }
    // A Worktree session's worktree is never removed by closing it either.
    const { calls } = await close({ id: 's1', generation: 1, executionMode: 'worktree' })
    expect(calls.some(([operation]) => operation.startsWith('dev.worktree.'))).toBe(false)
    expect(calls.some(([operation]) => operation === 'dev.session.delete')).toBe(false)
  })

  // #336 Q32 (omarchy): closing a Worktree session no agent was prompted in kept its dirty
  // worktree but deleted the session, so nothing was left to reach or delete that worktree from.
  test('closing a Worktree session with no activity keeps it archived, terminals and all', async () => {
    const { result, calls } = await close(
      { id: 's1', generation: 2, hasActivity: false, executionMode: 'worktree' },
      [{ id: 't1', generation: 4, state: 'running' }]
    )
    expect(result).toEqual({ ok: true, value: 'archived' })
    expect(calls).toEqual([
      ['dev.session.get', { runtimeSessionId: 's1' }],
      ['dev.session.archive', { runtimeSessionId: 's1', expectedGeneration: 2 }],
    ])
  })

  // Andrew, Dec 4: "Be strict on what we save." Only an agent prompt keeps a session; the host's
  // `hasActivity` says whether one was sent (shell lines no longer count).
  test('the predicate: only an explicit no-prompt record is empty', async () => {
    const { worthArchiving } = await import('../src/sidebar/dev-nav-actions')
    expect(worthArchiving({ hasActivity: true })).toBe(true)
    expect(worthArchiving({ hasActivity: false })).toBe(false)
    expect(worthArchiving({})).toBe(true)
    expect(worthArchiving(undefined)).toBe(true)
    // Its sandbox or worktree outlives the archive, so the record does too (#336 Q18, Q32).
    expect(worthArchiving({ hasActivity: false, executionMode: 'sandbox' })).toBe(true)
    expect(worthArchiving({ hasActivity: false, executionMode: 'worktree' })).toBe(true)
    expect(worthArchiving({ hasActivity: false, executionMode: 'local' })).toBe(false)
  })

  test('an empty session the archive list already cleared counts as deleted', async () => {
    const { closeSession } = await import('../src/sidebar/dev-nav-actions')
    const service = runtime((command) => {
      if (command.operation === 'dev.session.get') return { generation: 1, hasActivity: false }
      if (command.operation === 'dev.terminal.list') return { items: [] }
      if (command.operation === 'dev.session.delete')
        return Object.assign(new Error('runtime session not found'), { code: 'not_found' })
      return {}
    })
    expect(await closeSession(service, scope, { id: 's1', generation: 1 })).toEqual({
      ok: true,
      value: 'deleted',
    })
    // Any other refused delete leaves it archived, which is still closed.
    const refused = runtime((command) => {
      if (command.operation === 'dev.session.get') return { generation: 1, hasActivity: false }
      if (command.operation === 'dev.terminal.list') return { items: [] }
      if (command.operation === 'dev.session.delete') return new Error('busy')
      return {}
    })
    expect(await closeSession(refused, scope, { id: 's1', generation: 1 })).toEqual({
      ok: true,
      value: 'archived',
    })
  })

  test('a session that cannot be read is archived, never deleted', async () => {
    const { closeSession } = await import('../src/sidebar/dev-nav-actions')
    const service = runtime((command) =>
      command.operation === 'dev.session.get' ? new Error('unreadable') : {}
    )
    expect(await closeSession(service, scope, { id: 's1', generation: 2 })).toEqual({
      ok: true,
      value: 'archived',
    })
    expect(service.commands.map(({ operation }) => operation)).toEqual([
      'dev.session.get',
      'dev.session.archive',
    ])
  })
})

test("a closed tab's worktree is found past the first page of archived ones", async () => {
  const host = runtime((command) => {
    if (command.operation !== 'dev.worktree.list') return {}
    const { cursor } = command.body as { cursor?: string }
    return cursor === undefined
      ? { items: [{ id: 'wt-old', generation: 1 }], nextCursor: '500' }
      : { items: [{ id: 'wt-1', generation: 5 }] }
  })
  expect(await keepWorktreeListed(host as never, scope, record)).toEqual({
    ok: true,
    value: undefined,
  })
  expect(host.commands.at(-1)).toMatchObject({
    operation: 'dev.worktree.unarchive',
    body: { worktreeId: 'wt-1', expectedGeneration: 5 },
  })
})

describe('project folders (adea#316)', () => {
  const projectId = '00000000-0000-4000-8000-000000000020'

  test('folders are read in one call; malformed rows are dropped', async () => {
    const service = runtime(() => ({
      items: [
        { id: 'f1', projectId, hostId: 'local', path: '/work/app', repoId: 'r', addedAt: 'x' },
        { id: 'f2', projectId, hostId: 'ssh:omarchy', path: '/home/app', rootId: 'root-1' },
        { id: 'f3', projectId, hostId: 'nowhere', path: '/x' },
      ],
      observedAt: '2026-12-02T12:00:00.000Z',
    }))
    expect(await listDevProjectFolders(service, scope)).toEqual([
      { id: 'f1', projectId, hostId: 'local', path: '/work/app', repoId: 'r' },
      { id: 'f2', projectId, hostId: 'ssh:omarchy', path: '/home/app', rootId: 'root-1' },
    ])
    expect(service.commands.map((command) => command.operation)).toEqual(['dev.project.folderList'])
    expect(
      await listDevProjectFolders(
        runtime(() => new Error('no')),
        scope
      )
    ).toBeUndefined()
  })

  test('a path on a machine is approved there first, then added by its root', async () => {
    const service = runtime((command) =>
      command.operation === 'dev.machine.rootAdd' ? { id: 'root-9' } : { id: 'f9' }
    )
    const result = await addProjectFolder(service, scope, {
      projectId,
      kind: 'machine-path',
      machine: 'omarchy',
      path: '/home/me/app',
    })
    expect(result.ok).toBe(true)
    expect(service.commands.map((command) => [command.operation, command.body])).toEqual([
      ['dev.machine.rootAdd', { machine: 'omarchy', path: '/home/me/app' }],
      ['dev.project.folderAdd', { projectId, machineRootId: 'root-9' }],
    ])
    for (const command of service.commands)
      expect(() =>
        devOperationDecoders[command.operation as 'dev.project.folderAdd'].request(command.body)
      ).not.toThrow()
  })

  test('a folder on this computer is authorized, then added by its bookmark', async () => {
    const service = runtime((command) =>
      command.operation === 'dev.project.authorizeRoot' ? { id: 'bm-1' } : { id: 'f1' }
    )
    await addProjectFolder(service, scope, { projectId, kind: 'local', absolutePath: '/work/b' })
    expect(service.commands.map((command) => [command.operation, command.body])).toEqual([
      ['dev.project.authorizeRoot', { absolutePath: '/work/b' }],
      ['dev.project.folderAdd', { projectId, rootBookmarkId: 'bm-1' }],
    ])
  })
})

// adea#343: an unreachable origin no longer stops a Worktree session; the new worktree says, in
// one line, that it started from the local base.
test('a worktree whose base could not be updated says it may be behind', () => {
  expect(baseNotUpdatedNote({ worktree: { id: 'w' }, baseNotUpdatedFrom: 'origin' })).toBe(
    'Started from the local base. It may be behind origin.'
  )
  expect(baseNotUpdatedNote({ worktree: { id: 'w' } })).toBeUndefined()
  expect(baseNotUpdatedNote(undefined)).toBeUndefined()
})

const peerSession = (id: string, archived = false) => ({
  id,
  projectId: 'p',
  repoId: 'r',
  worktreeId: 'w',
  lifecycle: 'active',
  generation: 1,
  archived,
})
const sessionsOf = (peers: Awaited<ReturnType<typeof listDevPeers>>) =>
  peers?.flatMap((peer) => peer.projects.flatMap((project) => project.sessions.map((s) => s.id)))

describe('machines this computer controls', () => {
  const PEER_SCOPE = { ...scope, runtimeNodeId: '00000000-0000-4000-8000-000000000009' }
  const machine = (sessions: (cursor: string | undefined) => unknown) =>
    runtime((command) => {
      const cursor = (command.body as { cursor?: string }).cursor
      switch (command.operation) {
        case 'dev.peer.list':
          return {
            items: [
              {
                machineId: 'm1',
                name: 'laptop',
                state: 'reachable',
                grant: 'live',
                access: 'full',
                scope: PEER_SCOPE,
              },
            ],
          }
        case 'dev.peer.projects':
          return { items: [{ id: 'p', repos: [{ canonicalRoot: '/code/app' }] }] }
        default:
          return sessions(cursor)
      }
    })
  test('a failed read keeps the sessions the machine last listed', async () => {
    const before = await listDevPeers(
      machine(() => ({ items: [peerSession('s1')] })),
      scope
    )
    expect(sessionsOf(before)).toEqual(['s1'])
    const away = machine(() => new Error('unreachable'))
    expect(sessionsOf(await listDevPeers(away, scope, () => before!))).toEqual(['s1'])
    expect(sessionsOf(await listDevPeers(away, scope))).toEqual([])
  })

  test("a live session is listed past the machine's first page of archived ones", async () => {
    const service = machine((cursor) =>
      cursor === undefined
        ? { items: [peerSession('old', true)], nextCursor: 'old' }
        : { items: [peerSession('s2')] }
    )
    expect(sessionsOf(await listDevPeers(service, scope))).toEqual(['s2'])
  })
})

test('a worktree kept out of a linked .adea folder says where it went', () => {
  expect(projectFolderLinkedNote({ worktree: { id: 'w' }, projectFolderLinked: true })).toBe(
    "This project's .adea folder is a link, so the worktree is in ADEA's own folder."
  )
  expect(projectFolderLinkedNote({ worktree: { id: 'w' } })).toBeUndefined()
  expect(projectFolderLinkedNote(undefined)).toBeUndefined()
})
