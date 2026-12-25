// Every workspace on this computer keeps its harness choices in one file. A change in one workspace
// must leave the others' choices: losing them turned a harness the person had switched off back on.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HarnessPreference, Scope } from '../../../packages/types/src/dev-runtime'
import { createHarnessPreferenceAuthority } from '../shell/src/dev-runtime/harness/preferences'

const scopeOf = (workspace: string): Scope => ({
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: `00000000-0000-4000-8000-0000000000${workspace}`,
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
})
const FIRST = scopeOf('a1')
const SECOND = scopeOf('b2')

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

const preference = (scope: Scope, id: string, enabled: boolean): HarnessPreference => ({
  scope,
  harnessInstallationId: id,
  enabled,
  sortKey: '0000000000',
  default: enabled,
  version: 1,
})

test("a workspace's harness choices survive a change and a reset in another workspace", () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-harness-prefs-'))
  folders.push(dataDir)
  const open = (scope: Scope) =>
    createHarnessPreferenceAuthority({ dataDir, scope, rootInstallationId: () => undefined })
  open(FIRST).upsert(preference(FIRST, 'codex', false))
  open(FIRST).upsert(preference(FIRST, 'claude', true))

  open(SECOND).upsert(preference(SECOND, 'codex', true))
  expect(open(FIRST).isDisabled('codex', undefined)).toBe(true)
  expect(open(FIRST).resolveDefault(undefined)).toMatchObject({
    preference: { harnessInstallationId: 'claude' },
  })
  expect(open(SECOND).isDisabled('codex', undefined)).toBe(false)

  open(SECOND).clear()
  expect(open(SECOND).stored()).toEqual([])
  expect(
    open(FIRST)
      .stored()
      .map((entry) => entry.harnessInstallationId)
      .toSorted()
  ).toEqual(['claude', 'codex'])
})
