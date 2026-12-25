// The harness CLI sign-in Settings › Providers runs: a fixed argv, exit code only, bounded time.
import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createHarnessSignIn,
  HARNESS_SIGN_IN_ARGS,
  runHarnessCliSignIn,
} from '../shell/src/dev-runtime/harness/sign-in'

function fakeCli(body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'adea-sign-in-'))
  const path = join(dir, 'cli')
  writeFileSync(path, `#!/bin/sh\necho "$@" > "${dir}/argv"\n${body}\n`)
  chmodSync(path, 0o755)
  return { dir, path, argv: () => readFileSync(join(dir, 'argv'), 'utf8').trim() }
}

describe('harness CLI sign-in', () => {
  test('runs the fixed argv and resolves when the CLI exits 0', async () => {
    const cli = fakeCli('exit 0')
    try {
      await runHarnessCliSignIn(cli.path, HARNESS_SIGN_IN_ARGS['claude-code'])
      expect(cli.argv()).toBe('auth login')
      await runHarnessCliSignIn(cli.path, HARNESS_SIGN_IN_ARGS.codex)
      expect(cli.argv()).toBe('login')
    } finally {
      rmSync(cli.dir, { recursive: true, force: true })
    }
  })

  test('a failed, missing or stalled sign-in rejects with a typed error', async () => {
    const failed = fakeCli('exit 3')
    const stalled = fakeCli('sleep 5')
    try {
      await expect(runHarnessCliSignIn(failed.path, ['login'])).rejects.toMatchObject({
        code: 'auth_required',
      })
      await expect(
        runHarnessCliSignIn(join(failed.dir, 'absent'), ['login'])
      ).rejects.toMatchObject({ code: 'spawn_failed' })
      await expect(
        runHarnessCliSignIn(stalled.path, ['login'], { timeoutMs: 100 })
      ).rejects.toMatchObject({ code: 'timeout' })
    } finally {
      rmSync(failed.dir, { recursive: true, force: true })
      rmSync(stalled.dir, { recursive: true, force: true })
    }
  })

  test('a new sign-in replaces one abandoned in the browser', async () => {
    const abandoned = fakeCli('exec sleep 60')
    const next = fakeCli('exit 0')
    const signIn = createHarnessSignIn()
    try {
      const first = signIn(abandoned.path, HARNESS_SIGN_IN_ARGS['claude-code'])
      const outcome = expect(first).rejects.toMatchObject({ code: 'cancelled' })
      await signIn(next.path, HARNESS_SIGN_IN_ARGS.codex)
      await outcome
      expect(next.argv()).toBe('login')
    } finally {
      rmSync(abandoned.dir, { recursive: true, force: true })
      rmSync(next.dir, { recursive: true, force: true })
    }
  })
})
