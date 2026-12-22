// Closing a session tab archives the session (`dev.session.archive`) when it had any activity.
// Archiving used to leave its shells and agents running in Herdr Core with no pane, tab or list
// entry to reach them (Andrew's Dev profile, Dec 3: dozens of processes under Herdr Core). Archiving
// now ends every terminal of that session: restart off, Core's kill, the terminal removed, and its
// harness run `cancelled` for "session archived". Another session's terminals stay up. A session
// archived while Core was unreachable has its terminals ended at the next launch, once Core is up.
// Real host, real Herdr Core, real git folders.
import { describe, expect, test } from 'bun:test'

import { commandFor, okValue } from './fixtures/dev-runtime-commands'
import {
  SCOPE,
  addProject,
  archiveSession,
  boot,
  launchHarness,
  livePid,
  newSession,
  processAlive,
  waitFor,
  type App,
  type Listed,
} from './fixtures/session-terminals'

/** Longer than Core's grace delay before it gives a lost kept terminal a fresh shell. */
const OUTLAST_RESTART_MS = 3_000

async function openShell(app: App, session: { id: string }, primary: Listed) {
  const created = okValue(
    await app.execute(
      commandFor('dev.terminal.create', SCOPE, {
        runtimeSessionId: session.id,
        worktreeId: primary.id,
        cols: 80,
        rows: 24,
      })
    )
  ) as { id: string }
  return { terminalId: created.id, pid: await livePid(app, created.id) }
}

describe('Archiving a session ends its terminals', () => {
  test("the archived session's shell and harness end and stay gone; another session's shell runs on", async () => {
    const app = await boot()
    try {
      const project = await addProject(app, 'app')
      const session = await newSession(app, project.projectId, project.primary)
      const launched = okValue(await launchHarness(app, session)) as { id: string }
      const run = await waitFor(
        () => app.host.harness!.history.list().find((entry) => entry.id === launched.id),
        'the harness run'
      )
      const harness = { terminalId: run.terminalId!, pid: await livePid(app, run.terminalId!) }
      const login = await openShell(app, session, project.primary)
      expect(app.coreRecord(login.terminalId)?.keep).toBe(true)
      const otherSession = await newSession(app, project.projectId, project.primary)
      const otherShell = await openShell(app, otherSession, project.primary)

      await archiveSession(app, app.run, session.id)

      for (const ended of [harness, login]) expect(processAlive(ended.pid)).toBe(false)
      for (const ended of [harness, login])
        await waitFor(
          () => (app.coreRecord(ended.terminalId) === undefined ? true : undefined),
          `terminal ${ended.terminalId} to be removed from Core`
        )
      await new Promise((resolve) => setTimeout(resolve, OUTLAST_RESTART_MS))
      for (const ended of [harness, login]) {
        expect(processAlive(ended.pid)).toBe(false)
        expect(app.coreRecord(ended.terminalId)).toBeUndefined()
      }
      expect(app.host.harness!.history.get(run.id)?.state).toBe('cancelled')
      expect(app.host.harness!.history.transitions(run.id).at(-1)).toMatchObject({
        to: 'cancelled',
        detail: 'session archived',
      })
      expect(processAlive(otherShell.pid)).toBe(true)
      expect(app.coreRecord(otherShell.terminalId)).toMatchObject({
        state: 'live',
        pid: otherShell.pid,
      })
    } finally {
      await app.dispose()
    }
  }, 60_000)

  test('a session archived while Core was unreachable has its terminals ended at the next launch', async () => {
    const app = await boot()
    let second: Awaited<ReturnType<App['launch']>> | undefined
    try {
      const project = await addProject(app, 'app')
      const session = await newSession(app, project.projectId, project.primary)
      const archived = await openShell(app, session, project.primary)
      const liveSession = await newSession(app, project.projectId, project.primary)
      const kept = await openShell(app, liveSession, project.primary)

      // The app's Core connection is gone: the archive is saved, but nothing can be ended.
      app.core.host.close()
      await archiveSession(app, app.run, session.id)
      expect(processAlive(archived.pid)).toBe(true)
      app.host.dispose()

      // The next launch, on a fresh connection to the same Core, ends what the archive left.
      second = await app.launch(app.core.openAnotherHost())
      await waitFor(
        () => (processAlive(archived.pid) ? undefined : true),
        "the archived session's shell to end"
      )
      await waitFor(
        () => (app.coreRecord(archived.terminalId) === undefined ? true : undefined),
        "the archived session's terminal to be removed from Core"
      )
      expect(processAlive(kept.pid)).toBe(true)
      expect(app.coreRecord(kept.terminalId)).toMatchObject({ state: 'live', pid: kept.pid })
    } finally {
      second?.host.dispose()
      await app.dispose()
    }
  }, 60_000)
})
