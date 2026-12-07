// Release-gate check for adea#336: the earlier Worktrees switch (`auto`/`on`/`off`) means the same
// thing to the desktop host that applies it and to Settings › Machines › Execution that shows it.
// The host reads `preferences.json` through `readWorktreesPreference` and applies
// `effectiveWorktrees`; Settings reads the same file's values through
// `machineDefaultExecutionMode`. For every stored value a profile can hold (including values an
// older or damaged file may carry), on every platform and GitButler state, the host's switch is ON
// exactly when Settings shows Worktree, nothing reads as Sandbox, and reading writes nothing.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { GitButlerInstallation } from '../../../packages/types/src/dev-runtime-gitbutler'
import {
  isExecutionMode,
  isLegacyWorktreesPreference,
  machineDefaultExecutionMode,
  type LegacyGitButlerState,
} from '../../../packages/types/src/execution-mode'
import {
  effectiveWorktrees,
  readExecutionModePreference,
  readWorktreesPreference,
} from '../shell/src/gitbutler/host'

const scratch: string[] = []
afterAll(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A data folder whose `preferences.json` holds exactly `body` (raw text, so damage is possible). */
function dataDir(body: string | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-mode-migration-'))
  scratch.push(dir)
  if (body !== undefined) {
    mkdirSync(join(dir, 'desktop-state'))
    writeFileSync(join(dir, 'desktop-state', 'preferences.json'), body)
  }
  return dir
}

const INSTALLATIONS: Readonly<Record<string, GitButlerInstallation>> = {
  supported: {
    state: 'installed',
    version: '0.23.2',
    path: '/bin/but',
    channel: 'app',
    supported: true,
  },
  outdated: {
    state: 'installed',
    version: '0.1.0',
    path: '/bin/but',
    channel: 'app',
    supported: false,
  },
  missing: { state: 'missing' },
}

const PLATFORMS: readonly NodeJS.Platform[] = ['darwin', 'linux', 'win32']

/** Stored preference files a profile can hold: fresh, pre-#325, chosen, and damaged. */
const STORED: readonly Readonly<{ name: string; body: string | undefined }>[] = [
  { name: 'no file (fresh profile)', body: undefined },
  { name: 'empty object', body: '{}' },
  { name: 'legacy auto', body: JSON.stringify({ worktrees: 'auto' }) },
  { name: 'legacy on', body: JSON.stringify({ worktrees: 'on' }) },
  { name: 'legacy off', body: JSON.stringify({ worktrees: 'off' }) },
  { name: 'legacy boolean true', body: JSON.stringify({ worktrees: true }) },
  { name: 'legacy upper-case ON', body: JSON.stringify({ worktrees: 'ON' }) },
  { name: 'legacy null', body: JSON.stringify({ worktrees: null }) },
  { name: 'not JSON', body: '{"worktrees": "off"' },
  {
    name: 'chosen local over legacy on',
    body: JSON.stringify({ worktrees: 'on', executionMode: 'local' }),
  },
  {
    name: 'chosen worktree over legacy off',
    body: JSON.stringify({ worktrees: 'off', executionMode: 'worktree' }),
  },
  { name: 'unknown mode', body: JSON.stringify({ worktrees: 'off', executionMode: 'remote' }) },
]

/**
 * What Settings reads from the same file. The preferences boundary
 * (`normalizeWorkspacePreferences`, pinned in workspace-ui's preferences test) keeps a known mode
 * and a known legacy value and reads anything else as no mode and `auto`.
 */
function settingsView(dir: string) {
  let raw: { executionMode?: unknown; worktrees?: unknown } = {}
  try {
    raw = JSON.parse(readFileSync(join(dir, 'desktop-state', 'preferences.json'), 'utf8'))
  } catch {
    raw = {}
  }
  const executionMode = isExecutionMode(raw.executionMode) ? raw.executionMode : null
  // The host's own reader of the stored mode agrees with the boundary's.
  expect(readExecutionModePreference(dir) ?? null).toBe(executionMode)
  return {
    executionMode,
    worktrees: isLegacyWorktreesPreference(raw.worktrees) ? raw.worktrees : ('auto' as const),
  }
}

/** The GitButler state Settings derives from the host's report (dev-view `legacyGitButler`). */
function legacyGitButler(installation: GitButlerInstallation): LegacyGitButlerState {
  if (installation.state === 'missing' || installation.state === 'unavailable')
    return installation.state
  return installation.supported ? 'supported' : 'outdated'
}

describe('legacy Worktrees preference: host and Settings agree (adea#336)', () => {
  for (const stored of STORED)
    test(`${stored.name}`, () => {
      const dir = dataDir(stored.body)
      const before = stored.body
      for (const platform of PLATFORMS)
        for (const [label, installation] of Object.entries(INSTALLATIONS)) {
          const host =
            platform === 'win32'
              ? ({ state: 'unavailable', reason: 'unsupported_platform' } as const)
              : installation
          const applied = effectiveWorktrees(readWorktreesPreference(dir), host, platform)
          const shown = machineDefaultExecutionMode(settingsView(dir), {
            platform,
            gitbutler: legacyGitButler(host),
          })
          // Never Sandbox from a migration, and the host's switch matches what Settings shows.
          expect(shown.mode, `${platform}/${label}`).not.toBe('sandbox')
          expect(applied, `${platform}/${label}`).toBe(shown.mode === 'worktree')
          // A second read is the same answer (idempotent).
          expect(
            machineDefaultExecutionMode(settingsView(dir), {
              platform,
              gitbutler: legacyGitButler(host),
            })
          ).toEqual(shown)
        }
      // Reading never rewrote the file.
      if (before === undefined)
        expect(() => readFileSync(join(dir, 'desktop-state', 'preferences.json'))).toThrow()
      else expect(readFileSync(join(dir, 'desktop-state', 'preferences.json'), 'utf8')).toBe(before)
    })

  test('Windows keeps Worktree for auto and damaged values; Local only when chosen or off', () => {
    const windows = { platform: 'win32', gitbutler: 'unavailable' } as const
    expect(
      machineDefaultExecutionMode(settingsView(dataDir('{"worktrees":true}')), windows).mode
    ).toBe('worktree')
    expect(
      machineDefaultExecutionMode(settingsView(dataDir('{"worktrees":"off"}')), windows).mode
    ).toBe('local')
    expect(
      machineDefaultExecutionMode(settingsView(dataDir('{"executionMode":"local"}')), windows)
    ).toEqual({ mode: 'local', origin: 'stored' })
  })
})
