// The shell's command registry is the whole desktop surface: a name the client
// calls but this registry does not know fails at runtime. The per-command
// contract tests live in `scripts/desktop-*.test.ts`; this keeps the registry
// exercised from the desktop lane it belongs to.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCommandSurface } from '../shell/src/commands'
import { SETTINGS_PANES, createMacPermissionService } from '../shell/src/desktop-permissions'
import { createRelayApprovalQueue } from '../shell/src/pi-device/relay-approval-queue'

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
      expect(await bare('desktop_update_channel_save', { channel: 'dev' })).toEqual({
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
        channel: async () => (calls.push('channel'), 'dev' as const),
        saveChannel: async (channel: unknown) => (
          calls.push(`save:${String(channel)}`),
          'dev' as const
        ),
      } as unknown as NonNullable<Parameters<typeof createCommandSurface>[1]>['updates']
      const wired = createCommandSurface(dataDir, { updates })
      await wired('desktop_update_status')
      await wired('desktop_update_check')
      await wired('desktop_update_install', { expectedVersion: '2026.10.30', approved: true })
      await wired('desktop_update_channel')
      await wired('desktop_update_channel_save', { channel: 'dev' })
      expect(calls).toEqual(['status', 'check', 'install:2026.10.30', 'channel', 'save:dev'])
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
      const wired = createCommandSurface(dataDir, { relayApprovals })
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

  test('answers the Pi host spend alert, or null before one is reported', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      expect(await createCommandSurface(dataDir)('pi_spend_alert')).toEqual({
        ok: true,
        value: null,
      })
      const notice = {
        at: 't',
        committedMicrounits: 1,
        requestedMicrounits: 2,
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

      expect(
        invoke('desktop_preferences_save', {
          preferences: { dictationLocale: 'en-US', version: 1 },
        })
      ).toEqual({ ok: true, value: null })
      expect(invoke('desktop_preferences_load')).toEqual({
        ok: true,
        value: { dictationLocale: 'en-US', version: 1 },
      })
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
