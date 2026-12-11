import { describe, expect, test } from 'bun:test'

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
