// Projects and sessions made signed out follow the person into their account's own workspace, with
// the agent still running in its terminal. Real hosts, a real Herdr Core, real git folders.
import { expect, test } from 'bun:test'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ProjectSummary } from '../../../packages/types/src/index'
import {
  createCarryOver,
  type CarryOver,
  type HomeProjects,
} from '../shell/src/dev-runtime/carry-over'
import { commandFor, okValue } from './fixtures/dev-runtime-commands'
import {
  addProject,
  boot,
  launchHarness,
  livePid,
  newSession,
  OTHER_WORKSPACE,
  processAlive,
  SCOPE,
  waitFor,
  type Listed,
} from './fixtures/session-terminals'

const ACCOUNT = { ...SCOPE, workspaceId: OTHER_WORKSPACE }
const NOTE = '00000000-0000-4000-8000-0000000000d1'

const summary = (id: string, name: string): ProjectSummary => ({
  id,
  workspaceId: SCOPE.workspaceId,
  name,
  iconKey: 'rocket',
  sourceKind: 'none',
  accent: null,
  lifecycleState: 'active',
  visibility: 'workspace',
  sortOrder: 0,
  createdAt: '2026-12-29T00:00:00.000Z',
  updatedAt: '2026-12-29T00:00:00.000Z',
  version: 1,
})

/** The signed-out Home's project list, as `local-agent` keeps it. */
function homeWith(projects: ProjectSummary[], inUse: readonly string[] = []) {
  const listed = new Map(projects.map((project) => [project.id, project]))
  const home: HomeProjects = {
    list: (workspaceId) => (workspaceId === SCOPE.workspaceId ? [...listed.values()] : []),
    inUse: (_workspaceId, id) => inUse.includes(id),
    leave: (_workspaceId, id) => void listed.delete(id),
  }
  return { home, listed }
}

test('a running agent, its session and its project move into the account together', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'adea-carry-agent-'))
  const started = join(folder, 'started')
  const app = await boot({
    agent: `#!/bin/bash\necho up > '${started}'\nwhile :; do sleep 0.05; done\n`,
  })
  try {
    const project = await addProject(app, 'app')
    const session = await newSession(app, project.projectId, project.primary)
    const run = okValue(await launchHarness(app, session)) as { id: string; terminalId: string }
    await waitFor(() => existsSync(started) || undefined, 'the agent to start')
    const pid = await livePid(app, run.terminalId)
    app.host.dispose()

    const { home, listed } = homeWith([summary(project.projectId, 'My app'), summary(NOTE, 'Plan')])
    const lines: string[] = []
    const carry = createCarryOver({
      dataDir: app.dataDir,
      home,
      log: (line) => void lines.push(line),
    })
    expect(carry.pending(SCOPE)).toBe(true)
    carry.run(SCOPE, ACCOUNT)
    expect(lines).toEqual([
      "carry-over: 2 project(s) and 1 session(s) made signed out are now in the account's workspace",
    ])
    expect(carry.pending(SCOPE)).toBe(false)
    expect(listed.size).toBe(0)

    // The window is told which projects to make in the account, by name, until it says it did.
    const waiting = carry.waiting(OTHER_WORKSPACE)
    expect(waiting.moves).toEqual([{ from: SCOPE, to: ACCOUNT, ids: {} }])
    expect(waiting.projects.map(({ projectId, name }) => [projectId, name])).toEqual([
      [project.projectId, 'My app'],
      [NOTE, 'Plan'],
    ])
    carry.settle(OTHER_WORKSPACE, [NOTE])
    expect(carry.waiting(OTHER_WORKSPACE)).toEqual({
      moves: [],
      projects: [waiting.projects[0]!],
    })

    // Nothing on disk names the signed-out scope any more, but the journal, its emptied
    // store, and what is no part of a project (tools found, approvals already used).
    const left = Bun.spawnSync([
      'grep',
      '-rlI',
      SCOPE.workspaceId,
      join(app.dataDir, 'dev-runtime'),
    ])
      .stdout.toString()
      .split('\n')
      .filter(
        (file) =>
          file &&
          !/carried-over|discovery|authority-v2|identity\/|checkpoint-restores|approvals\/consumed/.test(
            file
          )
      )
    expect(left).toEqual([])

    const second = await app.launch(app.core.openAnotherHost(), {
      scope: ACCOUNT,
      carried: carry.sessions(),
    })
    try {
      await second.host.harness!.reconciled
      expect(second.host.projectSession!.getSession(session.id)).toMatchObject({
        id: session.id,
        scope: ACCOUNT,
        projectId: project.projectId,
      })
      const worktrees = (
        await second.run(commandFor('dev.worktree.list', ACCOUNT, { projectId: project.projectId }))
      ).items as Listed[]
      expect(worktrees.map(({ id }) => id)).toEqual([project.primary.id])
      expect(second.host.harness!.history.get(run.id)).toMatchObject({ scope: ACCOUNT })
      expect(['completed', 'failed', 'cancelled', 'disconnected']).not.toContain(
        second.host.harness!.history.get(run.id)!.state
      )
      expect(processAlive(pid)).toBe(true)
      // Herdr Core names the new workspace, so later starts need no memory of the carry.
      await waitFor(
        () =>
          app.coreRecord(run.terminalId)?.labels['adea.workspace'] === OTHER_WORKSPACE || undefined,
        'the terminal to be relabelled'
      )
    } finally {
      second.host.dispose()
    }
    const third = await app.launch(app.core.openAnotherHost(), { scope: ACCOUNT })
    try {
      await third.host.harness!.reconciled
      expect(['completed', 'failed', 'cancelled', 'disconnected']).not.toContain(
        third.host.harness!.history.get(run.id)!.state
      )
    } finally {
      third.host.dispose()
    }
    // Signed out again, the computer's own Home is empty, and nothing there ends the agent.
    const signedOut = await app.launch(app.core.openAnotherHost())
    try {
      expect(signedOut.host.projectSession!.getSession(session.id)).toBeUndefined()
      expect(processAlive(pid)).toBe(true)
    } finally {
      signedOut.host.dispose()
    }
  } finally {
    await app.dispose()
    rmSync(folder, { recursive: true, force: true })
  }
}, 60_000)

test('a folder the account already has keeps its project, and the sessions join it', async () => {
  const app = await boot()
  try {
    const project = await addProject(app, 'app')
    const session = await newSession(app, project.projectId, project.primary)
    app.host.dispose()
    const signedIn = await app.launch(app.core.openAnotherHost(), { scope: ACCOUNT })
    const bookmark = signedIn.host.roots.authorize({ scope: ACCOUNT, absolutePath: project.folder })
    const theirs = '00000000-0000-4000-8000-0000000000e1'
    await signedIn.run(
      commandFor('dev.project.import', ACCOUNT, { projectId: theirs, rootBookmarkId: bookmark.id })
    )
    const checkout = await waitForCheckout(signedIn, theirs)
    signedIn.host.dispose()

    const carry = createCarryOver({ dataDir: app.dataDir })
    carry.run(SCOPE, ACCOUNT)
    expect(carry.waiting(OTHER_WORKSPACE).projects).toEqual([])
    const after = await app.launch(app.core.openAnotherHost(), {
      scope: ACCOUNT,
      carried: carry.sessions(),
    })
    try {
      expect(after.host.projectSession!.getSession(session.id)).toMatchObject({
        projectId: theirs,
        repoId: checkout.repoId,
        worktreeId: checkout.id,
      })
      const listed = (
        await after.run(commandFor('dev.worktree.list', ACCOUNT, { projectId: theirs }))
      ).items as Listed[]
      expect(listed.map(({ id }) => id)).toEqual([checkout.id])
      const next = await after.run(
        commandFor('dev.session.create', ACCOUNT, {
          projectId: theirs,
          repoId: checkout.repoId,
          worktreeId: checkout.id,
        })
      )
      expect(next.projectId).toBe(theirs)
    } finally {
      after.host.dispose()
    }
  } finally {
    await app.dispose()
  }
}, 60_000)

type Launched = Awaited<ReturnType<Awaited<ReturnType<typeof boot>>['launch']>>
async function waitForCheckout(app: Launched, projectId: string): Promise<Listed> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { items } = await app.run(commandFor('dev.worktree.list', ACCOUNT, { projectId }))
    const [first] = items as Listed[]
    if (first) return first
    await Bun.sleep(10)
  }
  throw new Error('the project never got its checkout')
}

test('a carry cut short is finished by the next start, also signed out', async () => {
  const app = await boot()
  const kept = mkdtempSync(join(tmpdir(), 'adea-carry-kept-'))
  try {
    const project = await addProject(app, 'app')
    const session = await newSession(app, project.projectId, project.primary)
    app.host.dispose()
    const store = join(app.dataDir, 'dev-runtime', 'project-session')
    cpSync(store, kept, { recursive: true })
    createCarryOver({ dataDir: app.dataDir }).run(SCOPE, ACCOUNT)
    // As if the app had stopped before the signed-out store let go and the end was written down.
    cpSync(kept, store, { recursive: true, force: true })
    const journal = join(app.dataDir, 'dev-runtime', 'identity', 'carried-over.json')
    writeFileSync(journal, readFileSync(journal, 'utf8').replace('"moved"', '"moving"'))

    const next: CarryOver = createCarryOver({ dataDir: app.dataDir })
    expect(next.waiting(OTHER_WORKSPACE).projects).toEqual([])
    next.run(SCOPE)
    expect(next.pending(SCOPE)).toBe(false)
    expect(next.waiting(OTHER_WORKSPACE).projects).toHaveLength(1)
    const after = await app.launch(app.core.openAnotherHost(), { scope: ACCOUNT })
    try {
      expect(after.host.projectSession!.workspaceDeletionSessions().map(({ id }) => id)).toEqual([
        session.id,
      ])
      expect(after.host.projectSession!.workspaceDeletionProjects()).toHaveLength(1)
    } finally {
      after.host.dispose()
    }
  } finally {
    rmSync(kept, { recursive: true, force: true })
    await app.dispose()
  }
}, 60_000)

test('a store that cannot be read stops the carry before anything changed', async () => {
  const app = await boot()
  try {
    const project = await addProject(app, 'app')
    const session = await newSession(app, project.projectId, project.primary)
    app.host.dispose()
    const damaged = join(app.dataDir, 'dev-runtime', 'worktrees', 'worktrees.json')
    const good = readFileSync(damaged, 'utf8')
    writeFileSync(damaged, good.slice(0, -4))
    const lines: string[] = []
    const carry = createCarryOver({
      dataDir: app.dataDir,
      log: (line) => void lines.push(line),
    })
    carry.run(SCOPE, ACCOUNT)
    expect(lines).toEqual([expect.stringContaining('not finished, tried again at the next start')])
    // Not at every selection of a workspace: each would start the host again for nothing.
    expect(carry.pending(SCOPE)).toBe(false)
    expect(existsSync(join(app.dataDir, 'dev-runtime', 'identity', 'carried-over.json'))).toBe(
      false
    )
    writeFileSync(damaged, good)
    const signedOut = await app.launch(app.core.openAnotherHost())
    try {
      expect(signedOut.host.projectSession!.getSession(session.id)?.id).toBe(session.id)
    } finally {
      signedOut.host.dispose()
    }
  } finally {
    await app.dispose()
  }
}, 60_000)

test('a project kept signed out for its chat goes to each account as a project of its own', async () => {
  const app = await boot()
  try {
    const { folder, projectId } = await addProject(app, 'app')
    app.host.dispose()
    const { home, listed } = homeWith([summary(projectId, 'My app')], [projectId])
    const carry = createCarryOver({ dataDir: app.dataDir, home })
    carry.run(SCOPE, ACCOUNT)
    expect(listed.has(projectId)).toBe(true)
    expect(carry.pending(SCOPE)).toBe(false)

    // Used again signed out, then another account signs in: the first one has this id already.
    const signedOut = await app.launch(app.core.openAnotherHost())
    const { id } = signedOut.host.roots.authorize({ scope: SCOPE, absolutePath: folder })
    await signedOut.run(commandFor('dev.project.import', SCOPE, { projectId, rootBookmarkId: id }))
    signedOut.host.dispose()
    expect(carry.pending(SCOPE)).toBe(true)
    const other = '00000000-0000-4000-8000-000000000033'
    carry.run(SCOPE, { ...SCOPE, workspaceId: other })
    const [project] = carry.waiting(other).projects
    expect(project).toMatchObject({ name: 'My app' })
    expect(project!.projectId).not.toBe(projectId)
    expect(carry.waiting(OTHER_WORKSPACE).projects.map((each) => each.projectId)).toEqual([
      projectId,
    ])
  } finally {
    await app.dispose()
  }
}, 60_000)
