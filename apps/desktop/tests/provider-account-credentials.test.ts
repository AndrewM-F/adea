// A run or sign-in under a picked provider account must not see another account's key or token: the
// tools rank those above the account's own sign-in, so the wrong account would work, and pay.
import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  harnessCommandLine,
  harnessProgram,
} from '../shell/src/dev-runtime/terminal/harness-in-shell'
import { accountCredentialEnv } from '../shell/src/provider-credential-env'
import { runProviderCli } from '../shell/src/usage-limits'

const dirs: string[] = []
const added: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const name of added.splice(0)) delete process.env[name]
})

/** A stand-in for a provider's CLI that writes the environment it was given. */
function fakeCli() {
  const dir = mkdtempSync(join(tmpdir(), 'adea-account-env-'))
  dirs.push(dir)
  const path = join(dir, 'cli')
  writeFileSync(path, `#!/bin/sh\nenv > "${dir}/seen"\n`)
  chmodSync(path, 0o755)
  return { path, seen: () => readFileSync(join(dir, 'seen'), 'utf8').split('\n') }
}
const ambient = (names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, ['ambient', 'secret'].join('-')]))

test.skipIf(process.platform === 'win32')(
  'a harness under a picked account sees none of the credentials around it, only its own home',
  () => {
    const cli = fakeCli()
    const unsetEnv = accountCredentialEnv('codex')
    const launch = { env: { CODEX_HOME: '/profiles/a' }, unsetEnv }
    const environment = { ...process.env, ...ambient(unsetEnv), PERSONS_OWN: 'kept' }
    const program = harnessProgram({ shell: cli.path, ...launch })

    for (const [command, args, env] of [
      // Typed at a prompt whose start-up files exported the keys.
      ['/bin/sh', ['-c', harnessCommandLine({ executable: cli.path, ...launch })], {}],
      // The terminal's own program, on top of Core's environment.
      [program.argv[0]!, program.argv.slice(1), program.env],
    ] as const) {
      expect(spawnSync(command, [...args], { env: { ...environment, ...env } }).status).toBe(0)
      const seen = cli.seen()
      expect(seen.filter((line) => line.includes('ambient-'))).toEqual([])
      expect(seen).toContain('CODEX_HOME=/profiles/a')
      expect(seen).toContain('PERSONS_OWN=kept')
    }
  }
)

test('Windows, which has no env command, empties them for the program', () => {
  expect(
    harnessProgram(
      {
        shell: 'codex.exe',
        args: ['-c', 'a=b'],
        env: { CODEX_HOME: 'C:\\a' },
        unsetEnv: ['X_KEY'],
      },
      'win32'
    )
  ).toEqual({ argv: ['codex.exe', '-c', 'a=b'], env: { X_KEY: '', CODEX_HOME: 'C:\\a' } })
})

test.skipIf(process.platform === 'win32')(
  'signing in to an account never uses a token from the environment',
  async () => {
    const cli = fakeCli()
    // The refresh token makes `claude auth login` sign in with it instead of opening the browser.
    const names = [...accountCredentialEnv('claude-code'), ...accountCredentialEnv('codex')]
    expect(names).toContain('CLAUDE_CODE_OAUTH_REFRESH_TOKEN')
    for (const [name, value] of Object.entries(ambient(names)))
      if (process.env[name] === undefined) {
        process.env[name] = value
        added.push(name)
      }
    expect(
      await runProviderCli([cli.path, 'auth', 'login'], { CLAUDE_CONFIG_DIR: '/a' }, 5_000)
    ).toBe(0)
    const seen = cli.seen()
    expect(seen.filter((line) => names.includes(line.split('=')[0]!))).toEqual([])
    expect(seen).toContain('CLAUDE_CONFIG_DIR=/a')
  }
)
