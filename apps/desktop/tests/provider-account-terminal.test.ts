// A harness terminal started under a picked provider account must leave out the credentials it is
// told to, on a real Herdr Core: typed in the person's shell, and as the terminal's own program.
import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { addProject, boot, newSession, waitFor } from './fixtures/session-terminals'

test.each([
  ['typed in a shell', '#!/bin/sh\n'],
  ["the terminal's own program", undefined],
])(
  'a harness terminal leaves out the variables it is told to: %s',
  async (_, agent) => {
    const app = await boot(agent === undefined ? {} : { agent })
    try {
      const { projectId, primary } = await addProject(app, 'account')
      const session = await newSession(app, projectId, primary)
      const seen = join(app.dataDir, 'seen')
      const cli = join(app.dataDir, 'cli.sh')
      writeFileSync(cli, `#!/bin/sh\nenv > '${seen}.part'\nmv '${seen}.part' '${seen}'\n`, {
        mode: 0o755,
      })
      const started = await app.host.terminal!.spawnHarnessTerminal({
        runtimeSessionId: session.id,
        worktreeId: primary.id,
        shell: cli,
        env: { CODEX_HOME: '/profiles/a' },
        // Every terminal here has a HOME, so it stands in for a key around the harness.
        unsetEnv: ['HOME'],
      })
      expect(started.ok).toBe(true)
      const env = await waitFor(
        () => (existsSync(seen) ? readFileSync(seen, 'utf8').split('\n') : undefined),
        'the harness to start'
      )
      expect(env).toContain('CODEX_HOME=/profiles/a')
      expect(env.filter((line) => line.startsWith('HOME='))).toEqual([])
    } finally {
      await app.dispose()
    }
  },
  30_000
)
