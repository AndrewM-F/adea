// The shell's command registry is the whole desktop surface: a name the client
// calls but this registry does not know fails at runtime. The per-command
// contract tests live in `scripts/desktop-*.test.ts`; this keeps the registry
// exercised from the desktop lane it belongs to.
import { describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { whileUnreadable } from './fs-faults'
import { createCommandSurface } from '../shell/src/commands'
import {
  resetTerminalAppearance,
  terminalAppearanceEnv,
} from '../shell/src/dev-runtime/terminal/terminal-appearance'
import { FileChooserMissingError, FilePickerBusyError } from '../shell/src/folder-picker'
import { SETTINGS_PANES, createMacPermissionService } from '../shell/src/desktop-permissions'
import { AutomationRefusal } from '../shell/src/pi-device/local-automations'
import { createRelayApprovalQueue } from '../shell/src/pi-device/relay-approval-queue'

function preferenceTemporaryFiles(dataDir: string): string[] {
  return readdirSync(join(dataDir, 'desktop-state')).filter(
    (name) => name.startsWith('.preferences.json.') && name.endsWith('.tmp')
  )
}

/** What was in each damaged copy of `name` the shell kept beside the one it made again. */
function setAside(dataDir: string, name: string): string[] {
  const stateDir = join(dataDir, 'desktop-state')
  return readdirSync(stateDir)
    .filter((file) => file.startsWith(`${name}.corrupt-`))
    .map((file) => readFileSync(join(stateDir, file), 'utf8'))
}

/** The preferences file as the shell's store reads it: null when absent or unreadable. */
function storedPreferences(dataDir: string): unknown {
  try {
    return JSON.parse(readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8'))
  } catch {
    return null
  }
}

/** A preferences file written before the versioned protocol, as an earlier release left it. */
function seedPreferences(dataDir: string, preferences: unknown): void {
  mkdirSync(join(dataDir, 'desktop-state'), { recursive: true })
  writeFileSync(join(dataDir, 'desktop-state', 'preferences.json'), JSON.stringify(preferences))
}

describe('desktop shell command surface', () => {
  test('serves the update commands from the injected updater, unavailable without one', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const bare = createCommandSurface(dataDir, { appVersion: '2026.10.29' })
      expect(await bare('desktop_update_status')).toMatchObject({
        ok: true,
        value: { phase: 'unavailable', current_version: '2026.10.29' },
      })
      expect(await bare('desktop_update_channel')).toEqual({ ok: true, value: 'stable' })
      expect(await bare('desktop_update_channel_save', { channel: 'pre-release' })).toEqual({
        ok: false,
        error: 'Signed updates are not available for this Adea build',
      })

      const calls: string[] = []
      const updates = {
        status: () => (calls.push('status'), { phase: 'current' }),
        check: async () => (calls.push('check'), { phase: 'current' }),
        install: async (args?: Record<string, unknown>) => (
          calls.push(`install:${String(args?.expectedVersion)}`),
          { phase: 'installed' }
        ),
        channel: async () => (calls.push('channel'), 'pre-release' as const),
        saveChannel: async (channel: unknown) => (
          calls.push(`save:${String(channel)}`),
          'pre-release' as const
        ),
      } as unknown as NonNullable<Parameters<typeof createCommandSurface>[1]>['updates']
      const wired = createCommandSurface(dataDir, { updates })
      await wired('desktop_update_status')
      await wired('desktop_update_check')
      await wired('desktop_update_install', { expectedVersion: '2026.10.30', approved: true })
      await wired('desktop_update_channel')
      // A saved or chosen legacy `dev` channel follows pre-release.
      await wired('desktop_update_channel_save', { channel: 'dev' })
      expect(calls).toEqual([
        'status',
        'check',
        'install:2026.10.30',
        'channel',
        'save:pre-release',
      ])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('lists and answers waiting relay approvals, refusing anything not waiting', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const bare = createCommandSurface(dataDir)
      expect(await bare('relay_approvals_list')).toEqual({ ok: true, value: [] })
      expect(await bare('relay_approval_answer', { requestId: 'r', approved: true })).toEqual({
        ok: false,
        error: 'relay_approval_not_waiting',
      })

      const relayApprovals = createRelayApprovalQueue()
      const answered = relayApprovals.confirm({
        requestId: 'r1',
        kind: 'session',
        memberName: 'Dana',
        isSelf: true,
        access: 'commands',
        label: 'Firefox on Linux',
        sessionFingerprint: 'AAAA-BBBB',
        deviceFingerprint: 'CCCC-DDDD',
        requestedAt: '2026-10-31T12:00:00.000Z',
      })
      const pending = { code: 'ABCD-EFGH', expiresAt: '2026-10-31T12:10:00.000Z' }
      const wired = createCommandSurface(dataDir, {
        relayApprovals: {
          ...relayApprovals,
          pendingEnrollment: (workspaceId) => (workspaceId === 'w1' ? pending : undefined),
          thisDevice: (workspaceId) =>
            workspaceId === 'w1'
              ? { runtimeNodeId: 'node-1', deviceId: 'rnr_01J0000000000000000000000A' }
              : undefined,
        },
      })
      // Settings › Machines finds this computer among the account's machines by these ids.
      expect(await wired('relay_this_device', { workspaceId: 'w1' })).toEqual({
        ok: true,
        value: { runtimeNodeId: 'node-1', deviceId: 'rnr_01J0000000000000000000000A' },
      })
      expect(await wired('relay_this_device', { workspaceId: 'w2' })).toEqual({
        ok: true,
        value: null,
      })
      expect(await wired('relay_device_pending_enrollment', { workspaceId: 'w1' })).toEqual({
        ok: true,
        value: pending,
      })
      expect(await wired('relay_device_pending_enrollment', { workspaceId: 'w2' })).toEqual({
        ok: true,
        value: null,
      })
      expect(await wired('relay_device_pending_enrollment')).toEqual({
        ok: false,
        error: 'relay_enrollment_invalid',
      })
      expect(await wired('relay_approvals_list')).toMatchObject({
        ok: true,
        value: [{ requestId: 'r1', kind: 'session', sessionFingerprint: 'AAAA-BBBB' }],
      })
      expect(await wired('relay_approval_answer', { requestId: 'r1' })).toEqual({
        ok: false,
        error: 'relay_approval_invalid',
      })
      expect(await wired('relay_approval_answer', { requestId: 'r1', approved: true })).toEqual({
        ok: true,
        value: null,
      })
      expect(await answered).toBe(true)
      expect(await wired('relay_approvals_list')).toEqual({ ok: true, value: [] })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('automations: unsupported without a host, and a refusal is its code only', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const bare = createCommandSurface(dataDir)
      for (const [command, unsupported] of [
        ['automations', 'automations_unsupported'],
        // The pre-rename command (adea#445) answers with the code older windows know.
        ['user_workflows', 'user_workflows_unsupported'],
      ] as const) {
        expect(await bare(command, { workspaceId: 'w', operation: 'available' })).toEqual({
          ok: true,
          value: { available: false },
        })
        expect(await bare(command, { workspaceId: 'w', operation: 'list' })).toEqual({
          ok: false,
          error: unsupported,
        })
      }
      const asked: unknown[] = []
      const wired = createCommandSurface(dataDir, {
        automations: {
          call: async (workspaceId, operation, input) => {
            asked.push([workspaceId, operation, input])
            if (operation === 'cancel') throw new AutomationRefusal('USER_WORKFLOW_RUN_SETTLED')
            if (operation === 'runs') throw new AutomationRefusal('automations_outdated')
            if (operation === 'available') throw new Error('host detail')
            return { workflows: [] }
          },
        },
      })
      for (const command of ['automations', 'user_workflows']) {
        expect(
          await wired(command, { workspaceId: 'w', operation: 'list', input: { a: 1 } })
        ).toEqual({ ok: true, value: { workflows: [] } })
        expect(await wired(command, { workspaceId: 'w', operation: 'cancel' })).toEqual({
          ok: false,
          error: 'USER_WORKFLOW_RUN_SETTLED',
        })
        expect(await wired(command, { workspaceId: 'w', operation: 'available' })).toEqual({
          ok: true,
          value: { available: false },
        })
      }
      expect(await wired('automations', { workspaceId: 'w', operation: 'runs' })).toEqual({
        ok: false,
        error: 'automations_outdated',
      })
      expect(await wired('user_workflows', { workspaceId: 'w', operation: 'runs' })).toEqual({
        ok: false,
        error: 'user_workflows_outdated',
      })
      expect(asked[0]).toEqual(['w', 'list', { a: 1 }])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('answers where a damaged chats store was kept, or null when none was', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      expect(await createCommandSurface(dataDir)('local_agent_kept_store')).toEqual({
        ok: true,
        value: null,
      })
      const wired = createCommandSurface(dataDir, { keptChats: () => '/data/chats.corrupt-1' })
      expect(await wired('local_agent_kept_store')).toEqual({
        ok: true,
        value: '/data/chats.corrupt-1',
      })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('names the settings files that turned out damaged since this start', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const stateDir = join(dataDir, 'desktop-state')
      const surface = createCommandSurface(dataDir)
      expect(await surface('desktop_damaged_settings')).toEqual({ ok: true, value: [] })
      const now = Date.now()
      for (const [name, text] of [
        ['device-sync.json', '{"enabled":tr'],
        ['window.json', '{}'],
        [`usage.json.corrupt-${now}`, '{'],
        // Told at the start it was found in.
        ['usage.json.corrupt-1700000000000', '{'],
      ] as const)
        writeFileSync(join(stateDir, name), text)
      expect(await surface('desktop_damaged_settings')).toEqual({
        ok: true,
        value: ['device-sync.json', `usage.json.corrupt-${now}`].map((name) =>
          join(stateDir, name)
        ),
      })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('answers what stands in for unreadable spend caps, or null when they are fine', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      expect(await createCommandSurface(dataDir)('pi_spend_cap_stand_in')).toEqual({
        ok: true,
        value: null,
      })
      const wired = createCommandSurface(dataDir, { spendCapStandIn: () => 'last' })
      expect(await wired('pi_spend_cap_stand_in')).toEqual({ ok: true, value: 'last' })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('answers the Pi host spend alert, or null before one is reported', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      expect(await createCommandSurface(dataDir)('pi_spend_alert')).toEqual({
        ok: true,
        value: null,
      })
      const notice = {
        at: 't',
        spentMicrounits: 1,
        heldMicrounits: 2,
        capMicrounits: 3,
        alertMicrounits: 4,
      }
      const wired = createCommandSurface(dataDir, { piSpend: { alert: () => notice } })
      expect(await wired('pi_spend_alert')).toEqual({ ok: true, value: notice })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('accepts only the ephemeral Chat presentation hint through the guarded command surface', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    const updates: Array<string | undefined> = []
    try {
      const invoke = createCommandSurface(dataDir, {
        onChatPresentation: (focusedSessionId) => updates.push(focusedSessionId),
      })

      expect(
        invoke('desktop_chat_presentation', { focusedSessionId: 'runtime-session-id' })
      ).toEqual({ ok: true, value: null })
      expect(invoke('desktop_chat_presentation', {})).toEqual({ ok: true, value: null })
      expect(invoke('desktop_chat_presentation', { focusedSessionId: ['not-a-session'] })).toEqual({
        ok: true,
        value: null,
      })
      expect(invoke('desktop_chat_presentation', { focusedSessionId: 'a'.repeat(129) })).toEqual({
        ok: true,
        value: null,
      })
      expect(updates).toEqual(['runtime-session-id', undefined, undefined, undefined])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('hears which conversation a window shows, and takes anything else for none', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    const shown: Array<string | undefined> = []
    try {
      const invoke = createCommandSurface(dataDir, {
        onConversationPresentation: (channelId) => shown.push(channelId),
      })
      for (const channelId of ['channel-1', undefined, 42, 'x'.repeat(129)])
        expect(invoke('desktop_conversation_presentation', { channelId })).toEqual({
          ok: true,
          value: null,
        })
      expect(shown).toEqual(['channel-1', undefined, undefined, undefined])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('round-trips the local content and preferences families', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const invoke = createCommandSurface(dataDir, { authorizedWorkspaceId: () => 'workspace-1' })
      const created = invoke('local_content_create', {
        input: {
          contentType: 'task_objective',
          plaintext: 'Keep this private',
          sensitivity: 'restricted',
          storagePolicy: 'local_authority',
          synchronizationPolicy: 'local_only',
          workspaceId: 'workspace-1',
        },
      })
      expect(created.ok).toBe(true)
      const contentId = (created as { ok: true; value: { id: string } }).value.id
      const read = invoke('local_content_read', {
        input: { contentId, workspaceId: 'workspace-1' },
      })
      expect(read).toEqual({
        ok: true,
        value: expect.objectContaining({ plaintext: 'Keep this private' }),
      })
      const searched = invoke('local_content_search', {
        input: { query: 'private', workspaceId: 'workspace-1' },
      })
      expect(searched).toEqual({
        ok: true,
        value: [expect.objectContaining({ contentId })],
      })

      const empty = invoke('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string }
      }
      expect(
        invoke('desktop_preferences_compare_save', {
          revision: empty.value.revision,
          preferences: { dictationLocale: 'en-US', version: 1 },
        })
      ).toMatchObject({ ok: true, value: { updated: true } })
      expect(storedPreferences(dataDir)).toEqual({ dictationLocale: 'en-US', version: 1 })
      expect(
        JSON.parse(readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8'))
      ).toEqual({ dictationLocale: 'en-US', version: 1 })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('fences stale and out-of-order desktop preference writes', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const invoke = createCommandSurface(dataDir)
      const initial = invoke('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string; preferences: unknown }
      }
      expect(initial).toMatchObject({ ok: true, value: { preferences: null } })

      expect(
        invoke('desktop_preferences_compare_save', { revision: 7, preferences: { stale: true } })
      ).toEqual({ ok: false, error: 'desktop_preferences_revision_invalid' })

      const firstPreferences = { dictationLocale: 'en-GB', version: 2 }
      const firstSave = invoke('desktop_preferences_compare_save', {
        revision: initial.value.revision,
        preferences: firstPreferences,
      }) as { ok: true; value: { updated: boolean; revision: string } }
      expect(firstSave).toMatchObject({ ok: true, value: { updated: true } })
      expect(firstSave.value.revision).not.toBe(initial.value.revision)
      expect(storedPreferences(dataDir)).toEqual(firstPreferences)

      const staleSave = invoke('desktop_preferences_compare_save', {
        revision: initial.value.revision,
        preferences: { dictationLocale: 'stale', version: 0 },
      })
      expect(staleSave).toEqual({
        ok: true,
        value: { updated: false, revision: firstSave.value.revision },
      })
      expect(storedPreferences(dataDir)).toEqual(firstPreferences)

      const beforeFence = invoke('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string; preferences: unknown }
      }
      const fenced = invoke('desktop_preferences_fence') as {
        ok: true
        value: { revision: string; preferences: unknown }
      }
      expect(fenced.value.preferences).toEqual(firstPreferences)
      expect(fenced.value.revision).not.toBe(beforeFence.value.revision)
      expect(
        invoke('desktop_preferences_compare_save', {
          revision: beforeFence.value.revision,
          preferences: { dictationLocale: 'late', version: 3 },
        })
      ).toEqual({ ok: true, value: { updated: false, revision: fenced.value.revision } })
      expect(storedPreferences(dataDir)).toEqual(firstPreferences)
      const afterFence = invoke('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string; preferences: unknown }
      }
      expect(afterFence.value.revision).toBe(fenced.value.revision)
      expect(
        invoke('desktop_preferences_compare_save', {
          revision: fenced.value.revision,
          preferences: { dictationLocale: 'en-US', version: 5 },
        })
      ).toMatchObject({ ok: true, value: { updated: true } })
      expect(storedPreferences(dataDir)).toEqual({ dictationLocale: 'en-US', version: 5 })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('coordinates snapshots, writes and fences across command surfaces', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const first = createCommandSurface(dataDir)
      const second = createCommandSurface(dataDir)
      const firstSnapshot = first('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string }
      }
      const secondSnapshot = second('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string }
      }
      expect(secondSnapshot.value.revision).toBe(firstSnapshot.value.revision)
      const saved = second('desktop_preferences_compare_save', {
        revision: secondSnapshot.value.revision,
        preferences: { windowOpacity: 'glassy' },
      }) as { ok: true; value: { updated: boolean; revision: string } }
      expect(saved.value.updated).toBe(true)
      expect(
        first('desktop_preferences_compare_save', {
          revision: firstSnapshot.value.revision,
          preferences: { windowOpacity: 'opaque' },
        })
      ).toEqual({ ok: true, value: { updated: false, revision: saved.value.revision } })
      const fenced = first('desktop_preferences_fence') as {
        ok: true
        value: { revision: string }
      }
      expect(
        second('desktop_preferences_compare_save', {
          revision: saved.value.revision,
          preferences: { windowOpacity: 'opaque' },
        })
      ).toEqual({ ok: true, value: { updated: false, revision: fenced.value.revision } })
      expect(storedPreferences(dataDir)).toEqual({ windowOpacity: 'glassy' })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('preferences and their revision are flushed before each replaces the saved one', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    const steps: string[] = []
    const [flush, rename] = [fs.fsyncSync, fs.renameSync]
    const spies = [
      spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        steps.push('flush')
        flush(fd)
      }),
      spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        steps.push(basename(String(to)))
        rename(from, to)
      }),
    ]
    try {
      const invoke = createCommandSurface(dataDir)
      const { value } = invoke('desktop_preferences_snapshot') as { value: { revision: string } }
      steps.length = 0
      invoke('desktop_preferences_compare_save', {
        revision: value.revision,
        preferences: { windowOpacity: 'glassy' },
      })
      expect(steps).toEqual(['flush', 'preferences-revision.json', 'flush', 'preferences.json'])
    } finally {
      for (const spy of spies) spy.mockRestore()
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('replaces corrupt revision state, keeping it aside and refusing the revisions before it', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const invoke = createCommandSurface(dataDir)
      const original = { windowOpacity: 'glassy' }
      seedPreferences(dataDir, original)
      let before = (invoke('desktop_preferences_snapshot') as { value: { revision: string } }).value
      const revisionPath = join(dataDir, 'desktop-state', 'preferences-revision.json')
      for (const corrupt of ['null', '{"revision":', '{"revision":"bad","versioned":true}']) {
        writeFileSync(revisionPath, corrupt)
        const stale = invoke('desktop_preferences_compare_save', {
          revision: before.revision,
          preferences: { stale: true },
        }) as { ok: true; value: { updated: boolean; revision: string } }
        expect(stale).toMatchObject({ ok: true, value: { updated: false } })
        expect(stale.value.revision).not.toBe(before.revision)
        expect(invoke('desktop_preferences_snapshot')).toEqual({
          ok: true,
          value: { revision: stale.value.revision, preferences: original },
        })
        expect(setAside(dataDir, 'preferences-revision.json')).toContain(corrupt)
        expect(storedPreferences(dataDir)).toEqual(original)
        before = stale.value
      }
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('replaces an unreadable preference coordination database and keeps the preferences', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const invoke = createCommandSurface(dataDir)
      const preferencesPath = join(dataDir, 'desktop-state', 'preferences.json')
      const lockPath = join(dataDir, 'desktop-state', 'preferences-coordination.sqlite')
      const original = '{"windowOpacity":"glassy"}'
      writeFileSync(preferencesPath, original)
      writeFileSync(lockPath, 'not a sqlite database')
      expect(invoke('desktop_preferences_snapshot')).toMatchObject({
        ok: true,
        value: { preferences: JSON.parse(original) },
      })
      expect(setAside(dataDir, 'preferences-coordination.sqlite')).toEqual([
        'not a sqlite database',
      ])
      expect(readFileSync(preferencesPath, 'utf8')).toBe(original)
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('refuses the revisions before it when established revision metadata disappears', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const first = createCommandSurface(dataDir)
      const second = createCommandSurface(dataDir)
      const initial = first('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string }
      }
      const saved = first('desktop_preferences_compare_save', {
        revision: initial.value.revision,
        preferences: { retained: true },
      }) as { ok: true; value: { updated: boolean; revision: string } }
      expect(saved).toMatchObject({ ok: true, value: { updated: true } })
      rmSync(join(dataDir, 'desktop-state', 'preferences-revision.json'))
      for (const revision of [initial.value.revision, saved.value.revision])
        expect(
          second('desktop_preferences_compare_save', { revision, preferences: { stale: true } })
        ).toMatchObject({ ok: true, value: { updated: false } })
      expect(storedPreferences(dataDir)).toEqual({ retained: true })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('invalidates the old preference revision when a write fails', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const invoke = createCommandSurface(dataDir)
      const initial = invoke('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string; preferences: unknown }
      }
      const preferencesPath = join(dataDir, 'desktop-state', 'preferences.json')
      mkdirSync(preferencesPath)

      expect(
        invoke('desktop_preferences_compare_save', {
          revision: initial.value.revision,
          preferences: { dictationLocale: 'en-US' },
        }).ok
      ).toBe(false)
      expect(preferenceTemporaryFiles(dataDir)).toEqual([])
      expect(invoke('desktop_preferences_snapshot').ok).toBe(false)
      expect(storedPreferences(dataDir)).toEqual(null)
      expect(preferenceTemporaryFiles(dataDir)).toEqual([])

      rmSync(preferencesPath, { recursive: true })
      const stale = invoke('desktop_preferences_compare_save', {
        revision: initial.value.revision,
        preferences: { dictationLocale: 'stale' },
      }) as { ok: true; value: { updated: boolean; revision: string } }
      expect(stale.value.updated).toBe(false)
      expect(stale.value.revision).not.toBe(initial.value.revision)
      expect(
        invoke('desktop_preferences_compare_save', {
          revision: stale.value.revision,
          preferences: { dictationLocale: 'en-US' },
        })
      ).toMatchObject({ ok: true, value: { updated: true } })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('keeps corrupt preferences aside, reads none and fences stale saves', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const invoke = createCommandSurface(dataDir)
      const initial = invoke('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string; preferences: unknown }
      }
      const preferencesPath = join(dataDir, 'desktop-state', 'preferences.json')
      const corruptBytes = Buffer.from('{"dictationLocale":')
      writeFileSync(preferencesPath, corruptBytes, { mode: 0o600 })

      expect(invoke('desktop_preferences_snapshot')).toMatchObject({
        ok: true,
        value: { preferences: null },
      })
      expect(setAside(dataDir, 'preferences.json')).toEqual([corruptBytes.toString()])

      writeFileSync(preferencesPath, corruptBytes, { mode: 0o600 })
      expect(invoke('desktop_preferences_fence')).toMatchObject({
        ok: true,
        value: { preferences: null },
      })
      expect(new Set(setAside(dataDir, 'preferences.json'))).toEqual(
        new Set([corruptBytes.toString()])
      )

      const staleSave = invoke('desktop_preferences_compare_save', {
        revision: initial.value.revision,
        preferences: { dictationLocale: 'stale', version: 0 },
      }) as { ok: true; value: { updated: boolean; revision: string } }
      expect(staleSave).toMatchObject({ ok: true, value: { updated: false } })
      expect(staleSave.value.revision).not.toBe(initial.value.revision)
      expect(existsSync(preferencesPath)).toBe(false)
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('keeps prior desktop preferences and removes temp files after a write failure', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const invoke = createCommandSurface(dataDir)
      const originalPreferences = { dictationLocale: 'en-US', version: 6 }
      seedPreferences(dataDir, originalPreferences)
      const beforeFailure = invoke('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string; preferences: unknown }
      }

      const cyclicPreferences: Record<string, unknown> = {}
      cyclicPreferences.self = cyclicPreferences
      expect(
        invoke('desktop_preferences_compare_save', {
          revision: beforeFailure.value.revision,
          preferences: cyclicPreferences,
        }).ok
      ).toBe(false)
      const afterFailure = invoke('desktop_preferences_snapshot') as {
        ok: true
        value: { revision: string; preferences: unknown }
      }
      expect(afterFailure.value.revision).not.toBe(beforeFailure.value.revision)
      expect(afterFailure.value.preferences).toEqual(originalPreferences)
      expect(preferenceTemporaryFiles(dataDir)).toEqual([])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('refuses unknown commands instead of evaluating them', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const invoke = createCommandSurface(dataDir)
      expect(invoke('desktop_surprise')).toEqual({
        error: 'unknown command: desktop_surprise',
        ok: false,
      })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('renderer_storage_snapshot refuses a foreign origin and is unwanted off CEF', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const invoke = createCommandSurface(dataDir)
      expect(
        await invoke('renderer_storage_snapshot', { origin: 'https://example.com', entries: {} })
      ).toEqual({ error: 'invalid renderer storage', ok: false })
      // macOS and Windows now draw with the system webview, and Linux keeps CEF for good.
      expect(
        await invoke('renderer_storage_snapshot', {
          origin: 'http://127.0.0.1:4789',
          entries: { rail: 'wide' },
        })
      ).toEqual({ ok: true, value: { wanted: false } })
      expect(
        await invoke('renderer_storage_snapshot', {
          origin: 'http://127.0.0.1:4789',
          delta: { version: 1, baseRevision: 'r1', set: { rail: 'narrow' }, remove: [] },
        })
      ).toEqual({ ok: true, value: { wanted: false } })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('desktop_file_pick answers from the injected file picker and refuses without one', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      expect(await createCommandSurface(dataDir)('desktop_file_pick', {})).toEqual({
        error: 'file_picker_unavailable',
        ok: false,
      })
      const invoke = createCommandSurface(dataDir, {
        pickFiles: async () => ['/Users/me/a.png', '/Users/me/b.txt'],
      })
      expect(await invoke('desktop_file_pick', {})).toEqual({
        ok: true,
        value: { paths: ['/Users/me/a.png', '/Users/me/b.txt'] },
      })
      // The chooser opens in the session's folder (#336 omarchy), and a Linux desktop with no
      // chooser answers so, for the window to say what to install.
      const asked: Array<{ startingFolder?: string }> = []
      const missing = createCommandSurface(dataDir, {
        pickFiles: async (request) => {
          asked.push(request)
          throw new FileChooserMissingError()
        },
      })
      expect(await missing('desktop_file_pick', { startingFolder: '/srv/app' })).toEqual({
        ok: true,
        value: { paths: [], chooserMissing: true },
      })
      expect(asked).toEqual([{ startingFolder: '/srv/app' }])
      // Another dialog that cannot be shared is open: the window says so.
      const busy = createCommandSurface(dataDir, {
        pickFiles: async () => {
          throw new FilePickerBusyError()
        },
      })
      expect(await busy('desktop_file_pick', {})).toEqual({
        ok: true,
        value: { paths: [], chooserBusy: true },
      })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('desktop_folder_pick answers from the injected native picker and refuses without one', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      // A host without the native picker (or a test surface without the
      // injection) refuses truthfully; the client's typed path input stays.
      const bare = createCommandSurface(dataDir)
      expect(await bare('desktop_folder_pick', {})).toEqual({
        error: 'folder_picker_unavailable',
        ok: false,
      })

      const requests: Array<{ startingFolder?: string }> = []
      const invoke = createCommandSurface(dataDir, {
        pickFolder: async (request) => {
          requests.push(request)
          return [join(dataDir, 'picked-project')]
        },
      })
      expect(
        await invoke('desktop_folder_pick', { startingFolder: '/Users/me/Developer' })
      ).toEqual({ ok: true, value: { paths: [join(dataDir, 'picked-project')] } })
      // A blank or non-string start folder is dropped, never forwarded.
      expect(await invoke('desktop_folder_pick', { startingFolder: '   ' })).toEqual({
        ok: true,
        value: { paths: [join(dataDir, 'picked-project')] },
      })
      expect(await invoke('desktop_folder_pick', { startingFolder: 42 })).toEqual({
        ok: true,
        value: { paths: [join(dataDir, 'picked-project')] },
      })
      expect(requests).toEqual([{ startingFolder: '/Users/me/Developer' }, {}, {}])

      // A picker failure surfaces as a refused command, not a fabricated path.
      const failing = createCommandSurface(dataDir, {
        pickFolder: async () => {
          throw new Error('panel could not open')
        },
      })
      expect(await failing('desktop_folder_pick', {})).toEqual({
        error: 'panel could not open',
        ok: false,
      })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('desktop_app_icon_apply validates the colourway and reports whether it was applied', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      // A shell with no native setter persists nothing here and says so.
      const bare = createCommandSurface(dataDir)
      expect(await bare('desktop_app_icon_apply', { variant: 'violet' })).toEqual({
        ok: true,
        value: { applied: false },
      })

      const seen: string[] = []
      const invoke = createCommandSurface(dataDir, {
        setAppIcon: async (variant) => {
          seen.push(variant)
          return true
        },
      })
      expect(await invoke('desktop_app_icon_apply', { variant: 'black' })).toEqual({
        ok: true,
        value: { applied: true },
      })
      expect(seen).toEqual(['black'])

      // An unknown colourway never reaches the native side.
      expect(await invoke('desktop_app_icon_apply', { variant: '../white' })).toEqual({
        error: 'invalid app icon',
        ok: false,
      })
      expect(seen).toEqual(['black'])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('default_terminal_* lists installed terminals, keeps one choice and refuses an unknown id', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      let installed = [
        { id: 'terminal', label: 'Terminal' },
        { id: 'ghostty', label: 'Ghostty' },
      ]
      const invoke = createCommandSurface(dataDir, { externalTerminals: () => installed })
      expect(await invoke('default_terminal_get')).toEqual({
        ok: true,
        value: { installed, selected: null },
      })
      expect(await invoke('default_terminal_set', { id: 'ghostty' })).toEqual({
        ok: true,
        value: { installed, selected: 'ghostty' },
      })
      // Not installed, not a string, or a path: nothing is stored and the choice stands.
      for (const id of ['warp', '../../bin/sh', 7, undefined])
        expect(await invoke('default_terminal_set', { id })).toMatchObject({ ok: false })
      expect(await invoke('default_terminal_get')).toMatchObject({ value: { selected: 'ghostty' } })
      // A terminal that was uninstalled reads as no choice, and the choice returns with the app.
      const ghostty = installed[1]!
      installed = [installed[0]!]
      expect(await invoke('default_terminal_get')).toMatchObject({ value: { selected: null } })
      installed = [...installed, ghostty]
      expect(await invoke('default_terminal_get')).toMatchObject({ value: { selected: 'ghostty' } })
      expect(await invoke('default_terminal_set', { id: null })).toMatchObject({
        value: { selected: null },
      })
      // The editor choice is a separate file, so the two never overwrite each other.
      await invoke('default_terminal_set', { id: 'terminal' })
      expect(await invoke('default_editor_get')).toMatchObject({ value: { selected: null } })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('default_editor_* lists installed editors, keeps one choice and refuses an unknown id', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      let installed = [
        { id: 'vscode', label: 'Visual Studio Code' },
        { id: 'zed', label: 'Zed' },
      ]
      const invoke = createCommandSurface(dataDir, { externalEditors: () => installed })
      expect(await invoke('default_editor_get')).toEqual({
        ok: true,
        value: { installed, selected: null, byExtension: {} },
      })
      expect(await invoke('default_editor_set', { id: 'zed' })).toEqual({
        ok: true,
        value: { installed, selected: 'zed', byExtension: {} },
      })
      // Not installed, not a string, or a path: nothing is stored and the choice stands.
      for (const id of ['cursor', '../../bin/sh', 7, undefined])
        expect(await invoke('default_editor_set', { id })).toMatchObject({ ok: false })
      expect(await invoke('default_editor_get')).toMatchObject({ value: { selected: 'zed' } })
      // An editor that was uninstalled reads as no choice, and the choice returns with the app.
      const zed = installed[1]!
      installed = [installed[0]!]
      expect(await invoke('default_editor_get')).toMatchObject({ value: { selected: null } })
      installed = [...installed, zed]
      expect(await invoke('default_editor_get')).toMatchObject({ value: { selected: 'zed' } })
      expect(await invoke('default_editor_set', { id: null })).toMatchObject({
        value: { selected: null },
      })

      // Per-file-type choices: a normalised extension maps to an installed editor and survives a
      // change of the default; null removes it; junk is refused and nothing is stored.
      expect(await invoke('file_opener_set', { extension: '.MD', id: 'vscode' })).toMatchObject({
        ok: true,
        value: { byExtension: { md: 'vscode' } },
      })
      await invoke('default_editor_set', { id: 'zed' })
      expect(await invoke('default_editor_get')).toMatchObject({
        value: { selected: 'zed', byExtension: { md: 'vscode' } },
      })
      for (const args of [
        { extension: '../x', id: 'zed' },
        { extension: 'a b', id: 'zed' },
        { extension: '', id: 'zed' },
        { extension: 'ts', id: 'cursor' },
        { extension: 'ts', id: 7 },
        { extension: 7, id: 'zed' },
      ])
        expect(await invoke('file_opener_set', args)).toMatchObject({ ok: false })
      expect(await invoke('default_editor_get')).toMatchObject({
        value: { byExtension: { md: 'vscode' } },
      })
      expect(await invoke('file_opener_set', { extension: 'md', id: null })).toMatchObject({
        value: { byExtension: {} },
      })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('terminal_appearance_set gives new terminals COLORFGBG for the reported scheme', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      resetTerminalAppearance()
      // Before any report, terminals start without the hint.
      expect(terminalAppearanceEnv()).toEqual({})
      const invoke = createCommandSurface(dataDir)
      expect(await invoke('terminal_appearance_set', { appearance: 'light' })).toEqual({
        ok: true,
        value: null,
      })
      expect(terminalAppearanceEnv()).toEqual({ COLORFGBG: '0;15' })
      expect(await invoke('terminal_appearance_set', { appearance: 'dark' })).toEqual({
        ok: true,
        value: null,
      })
      expect(terminalAppearanceEnv()).toEqual({ COLORFGBG: '15;0' })
      expect(await invoke('terminal_appearance_set', { appearance: 'dim' })).toEqual({
        error: 'invalid terminal appearance',
        ok: false,
      })
      expect(terminalAppearanceEnv()).toEqual({ COLORFGBG: '15;0' })
    } finally {
      resetTerminalAppearance()
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('a file type choice is refused, not saved over the others, while they cannot be read', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const installed = [{ id: 'zed', label: 'Zed' }]
      const invoke = createCommandSurface(dataDir, { externalEditors: () => installed })
      await invoke('file_opener_set', { extension: 'md', id: 'zed' })
      const path = join(dataDir, 'desktop-state', 'default-editor.json')
      expect(
        await whileUnreadable(path, () => invoke('file_opener_set', { extension: 'ts', id: 'zed' }))
      ).toMatchObject({ ok: false })
      expect(await invoke('default_editor_get')).toMatchObject({
        value: { byExtension: { md: 'zed' } },
      })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('login_item_* answers unsupported without a shell login item and validates the change', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const bare = createCommandSurface(dataDir)
      expect(await bare('login_item_status')).toEqual({
        ok: true,
        value: { supported: false, enabled: false },
      })
      expect(await bare('login_item_set', { enabled: true })).toEqual({
        error: 'login_item_unavailable',
        ok: false,
      })

      const seen: boolean[] = []
      const invoke = createCommandSurface(dataDir, {
        loginItem: {
          status: () => ({ supported: true, enabled: false }),
          set: (enabled) => {
            seen.push(enabled)
            return { supported: true, enabled }
          },
        },
      })
      expect(await invoke('login_item_set', { enabled: true })).toEqual({
        ok: true,
        value: { supported: true, enabled: true },
      })
      expect(await invoke('login_item_set', { enabled: 'yes' })).toEqual({
        error: 'invalid login item',
        ok: false,
      })
      expect(seen).toEqual([true])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('deep-links the screen-recording repair to the exact Screen Capture pane', async () => {
    // The permissions row's "Open System Settings" affordance must land on the
    // Screen Recording pane, never generic Settings and never a client-supplied
    // URL. This exercises the registry entry with the real desktop-permissions
    // service behind it (only the host runner is scripted), so a dropped
    // command registration or a drifted anchor fails here. Opening the pane
    // first dispatches the prompting capture request — macOS creates the TCC
    // entry only when the app itself asks — then opens the fixed anchor.
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    const argvCalls: Array<readonly string[]> = []
    try {
      const invoke = createCommandSurface(dataDir, {
        macPermissions: createMacPermissionService({
          platform: 'darwin',
          run: async (argv) => {
            argvCalls.push(argv)
            return { exitCode: 0, stdout: '', stderr: '', timedOut: false, spawnFailed: false }
          },
        }),
      })

      await expect(
        invoke('desktop_permissions_open_settings', { permissionId: 'screen_recording' })
      ).resolves.toEqual({
        ok: true,
        value: { permissionId: 'screen_recording', settingsUrl: SETTINGS_PANES.screen_recording },
      })
      expect(argvCalls).toHaveLength(2)
      expect(argvCalls[0]).toHaveLength(5)
      expect(argvCalls[0]?.[0]).toBe('/usr/bin/osascript')
      expect(argvCalls[0]?.[4]).toContain('CGRequestScreenCaptureAccess')
      expect(argvCalls[1]).toEqual(['/usr/bin/open', SETTINGS_PANES.screen_recording])
      expect(SETTINGS_PANES.screen_recording).toBe(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
      )

      // An unknown id is refused before the opener runs, so no client string
      // ever reaches argv.
      await expect(
        invoke('desktop_permissions_open_settings', { permissionId: 'nope' })
      ).resolves.toEqual({ ok: false, error: 'unknown permission id' })
      expect(argvCalls).toHaveLength(2)
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('accepts an ephemeral chat-presentation hint without exposing it as command authority', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    const received: Array<string | undefined> = []
    try {
      const invoke = createCommandSurface(dataDir, {
        onChatPresentation: (focusedSessionId) => received.push(focusedSessionId),
      })
      expect(invoke('desktop_chat_presentation', { focusedSessionId: 'session-1' })).toEqual({
        ok: true,
        value: null,
      })
      expect(invoke('desktop_chat_presentation', { focusedSessionId: 'x'.repeat(129) })).toEqual({
        ok: true,
        value: null,
      })
      expect(invoke('desktop_chat_presentation', { focusedSessionId: '' })).toEqual({
        ok: true,
        value: null,
      })
      expect(invoke('desktop_chat_presentation', { focusedSessionId: 42 })).toEqual({
        ok: true,
        value: null,
      })
      expect(received).toEqual(['session-1', undefined, undefined, undefined])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('reports the packaged app version instead of a placeholder', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const invoke = createCommandSurface(dataDir)
      const manifest = JSON.parse(readFileSync(join(import.meta.dir, '../package.json'), 'utf8'))
      expect(invoke('adea_app_version')).toEqual({ ok: true, value: manifest.version })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })
})
