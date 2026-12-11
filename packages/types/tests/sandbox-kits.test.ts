import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { isSandboxSource, SANDBOX_HARNESSES, sandboxKitsFor } from '../src/sandbox-session'

describe('sandbox agents and code', () => {
  test("each chosen harness is Docker's kit for it, in the listed order", () => {
    expect(sandboxKitsFor(['codex', 'claude-code'])).toEqual({
      kits: ['docker.io/sbx/claude-mixin:latest', 'docker.io/sbx/codex-mixin:latest'],
      left: [],
    })
    expect(sandboxKitsFor([])).toEqual({ kits: [], left: [] })
    expect(sandboxKitsFor(['nope'])).toEqual({ kits: [], left: [] })
  })

  // sbx refuses a sandbox whose kits both claim one credential ("one credential has one owner").
  test('a harness whose sign-in an earlier kit claims is left out, not sent to sbx', () => {
    expect(sandboxKitsFor(['claude-code', 'codex', 'pi'])).toEqual({
      kits: ['docker.io/sbx/claude-mixin:latest', 'docker.io/sbx/codex-mixin:latest'],
      left: ['pi'],
    })
    expect(sandboxKitsFor(['pi', 'codex']).kits).toEqual([
      'docker.io/sbx/codex-mixin:latest',
      'docker.io/sbx/pi-mixin:latest',
    ])
  })

  test('every harness names one registry kit and the sources are the four sbx offers', () => {
    for (const harness of SANDBOX_HARNESSES) expect(harness.kit).toMatch(/^docker\.io\/sbx\//)
    for (const source of ['clone', 'folder', 'worktree', 'forge'])
      expect(isSandboxSource(source)).toBe(true)
    expect(isSandboxSource('branch')).toBe(false)
  })
})

// Workspace preferences read the Sandbox settings at startup. The reply decoders stay in the lazy
// Dev chunks (scripts/build/client-bundle-budgets.ts, "runtime decoder contract lazy").
test('the Sandbox settings module carries no reply decoder helpers', async () => {
  const entry = join(import.meta.dir, '..', 'src', 'sandbox-preferences.ts')
  const build = await Bun.build({ entrypoints: [entry], minify: true, target: 'browser' })
  expect(build.success).toBe(true)
  const code = await build.outputs[0]!.text()
  expect(code).toContain('docker.io/sbx/codex-mixin:latest')
  expect(code).not.toContain('unknown key')
  expect(code).not.toContain('expected lowercase UUID')
})
