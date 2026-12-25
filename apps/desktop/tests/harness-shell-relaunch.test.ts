// A harness typed into the login shell outlives the app, and so does that shell once the harness
// quits. After a relaunch the host must still see the harness finish: a run nobody watches reads as
// working forever, refuses to be resumed, and what chat sends goes to a bare shell. Real host, real
// Herdr Core, real bash under the real wrapper.
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  addProject,
  boot,
  launchHarness,
  livePid,
  newSession,
  processAlive,
  waitFor,
} from './fixtures/session-terminals'
import { okValue } from './fixtures/dev-runtime-commands'

/** An agent that says it started, then waits for the test to tell it to quit with status 0. */
async function bootAgent() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'adea-shell-relaunch-')))
  const started = join(folder, 'started')
  const quit = join(folder, 'quit')
  const left = join(folder, 'left')
  const app = await boot({
    agent: `#!/bin/bash
echo up > '${started}'
while [ ! -e '${quit}' ]; do sleep 0.02; done
echo out > '${left}'
exit 0
`,
  })
  const project = await addProject(app, 'app')
  const session = await newSession(app, project.projectId, project.primary)
  const run = okValue(await launchHarness(app, session)) as { id: string; terminalId: string }
  await waitFor(() => existsSync(started) || undefined, 'the agent to start')
  const shell = await livePid(app, run.terminalId)
  return {
    app,
    run,
    shell,
    /** Whether the terminal's foreground process group is its shell's. */
    atShell: () => {
      const read = Bun.spawnSync(['ps', '-o', 'tpgid=', '-p', String(shell)])
      return Number(read.stdout.toString()) === shell
    },
    quit: () => writeFileSync(quit, ''),
    left: () => waitFor(() => existsSync(left) || undefined, 'the agent to quit'),
    async dispose() {
      await app.dispose()
      rmSync(folder, { recursive: true, force: true })
    },
  }
}

const ENDED = ['completed', 'failed', 'cancelled', 'disconnected']

test('a harness still running at a relaunch ends its run when it quits, and its shell stays', async () => {
  const rig = await bootAgent()
  try {
    rig.app.host.dispose()
    const second = await rig.app.launch(rig.app.core.openAnotherHost())
    try {
      const harness = second.host.harness!
      await harness.reconciled
      expect(ENDED).not.toContain(harness.history.get(rig.run.id)!.state)
      rig.quit()
      await waitFor(
        () => ENDED.includes(harness.history.get(rig.run.id)!.state) || undefined,
        'the run to end with its harness',
        4_000
      )
      expect(harness.history.transitions(rig.run.id).at(-1)).toMatchObject({
        detail: expect.stringContaining('terminal exit 0'),
      })
      expect(processAlive(rig.shell)).toBe(true)
    } finally {
      second.host.dispose()
    }
  } finally {
    await rig.dispose()
  }
}, 30_000)

test('a harness that quit while the app was closed has its run ended at the relaunch', async () => {
  const rig = await bootAgent()
  try {
    rig.app.host.dispose()
    rig.quit()
    await rig.left()
    await waitFor(() => rig.atShell() || undefined, 'the shell to be in front again')
    const second = await rig.app.launch(rig.app.core.openAnotherHost())
    try {
      const harness = second.host.harness!
      await harness.reconciled
      await waitFor(
        () => ENDED.includes(harness.history.get(rig.run.id)!.state) || undefined,
        'the run to end at the relaunch',
        4_000
      )
      expect(harness.history.get(rig.run.id)!.state).toBe('disconnected')
      expect(processAlive(rig.shell)).toBe(true)
    } finally {
      second.host.dispose()
    }
  } finally {
    await rig.dispose()
  }
}, 30_000)
