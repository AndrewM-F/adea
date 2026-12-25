// Settings › Harnesses › Launch defaults: the flags every agent launch adds without the person
// typing them. Pins each family's skip-permission switch (checked against each CLI's own docs),
// the version gate, how the person's extra flags are split, the order the parts are added in, and
// that the store keeps the choices across reads.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { claudeStreamArgv } from '../shell/src/dev-runtime/harness/claude-stream-driver'
import { createHarnessLaunchDefaultsAuthority } from '../shell/src/dev-runtime/harness/launch-defaults'
import {
  DEFAULT_HARNESS_LAUNCH_PREFERENCES,
  GUEST_HARNESS_ENV_KEYS,
  harnessSkipPermissionsDefaults,
  harnessTerminalLaunchDefaults,
  parseHarnessExtraFlags,
  skipsHarnessPermissions,
} from '../shell/src/dev-runtime/harness/launch-options'

describe('skip permission prompts', () => {
  test("each family gets its own CLI's switch", () => {
    expect(harnessSkipPermissionsDefaults('claude-code').args).toEqual([
      '--dangerously-skip-permissions',
    ])
    expect(harnessSkipPermissionsDefaults('codex').args).toEqual([
      '--dangerously-bypass-approvals-and-sandbox',
    ])
    expect(harnessSkipPermissionsDefaults('antigravity').args).toEqual([
      '--dangerously-skip-permissions',
    ])
    for (const family of ['gemini', 'qwen', 'hermes', 'crush', 'kimi'])
      expect(harnessSkipPermissionsDefaults(family).args).toEqual(['--yolo'])
    expect(harnessSkipPermissionsDefaults('copilot').args).toEqual(['--allow-all'])
    expect(harnessSkipPermissionsDefaults('cursor').args).toEqual(['--force'])
    expect(harnessSkipPermissionsDefaults('kiro').args).toEqual(['--trust-all-tools'])
    expect(harnessSkipPermissionsDefaults('devin').args).toEqual(['--permission-mode', 'dangerous'])
    expect(harnessSkipPermissionsDefaults('goose')).toEqual({
      args: [],
      env: { GOOSE_MODE: 'auto' },
    })
  })

  test('families with no per-launch switch are left as they are', () => {
    for (const family of ['pi', 'auggie', 'kilo', 'droid', 'unknown']) {
      expect(skipsHarnessPermissions(family)).toBe(false)
      expect(harnessSkipPermissionsDefaults(family)).toEqual({ args: [], env: {} })
    }
    expect(skipsHarnessPermissions(undefined)).toBe(false)
  })

  test('OpenCode gets --auto only from the version that takes it', () => {
    expect(harnessSkipPermissionsDefaults('opencode', '1.17.11').args).toEqual([])
    expect(harnessSkipPermissionsDefaults('opencode', '1.17.12').args).toEqual(['--auto'])
    expect(harnessSkipPermissionsDefaults('opencode', 'opencode 2.4.3').args).toEqual(['--auto'])
    // An unknown version is assumed current.
    expect(harnessSkipPermissionsDefaults('opencode').args).toEqual(['--auto'])
  })

  test("Goose's switch reaches a harness in a sandbox", () => {
    expect(GUEST_HARNESS_ENV_KEYS.has('GOOSE_MODE')).toBe(true)
    expect(GUEST_HARNESS_ENV_KEYS.has('CLAUDE_CODE_NO_FLICKER')).toBe(true)
  })

  test('the Claude stream lane bypasses permissions only when asked', () => {
    const plain = claudeStreamArgv('claude', {})
    expect(plain[plain.indexOf('--permission-mode') + 1]).toBe('default')
    const bypass = claudeStreamArgv('claude', { skipPermissions: true })
    expect(bypass[bypass.indexOf('--permission-mode') + 1]).toBe('bypassPermissions')
    expect(bypass.filter((word) => word === '--permission-mode')).toHaveLength(1)
  })
})

describe('extra flags', () => {
  test('are split like shell words', () => {
    expect(parseHarnessExtraFlags('')).toEqual([])
    expect(parseHarnessExtraFlags('  --model opus  ')).toEqual(['--model', 'opus'])
    expect(parseHarnessExtraFlags(`-c 'tui.theme="dark"' --x "a b"`)).toEqual([
      '-c',
      'tui.theme="dark"',
      '--x',
      'a b',
    ])
    expect(parseHarnessExtraFlags('--name a\\ b')).toEqual(['--name', 'a b'])
    expect(parseHarnessExtraFlags(`--settings '{"a":1}'`)).toEqual(['--settings', '{"a":1}'])
  })

  test('keep the backslashes of a Windows path on Windows', () => {
    const windows = (text: string) => parseHarnessExtraFlags(text, 'win32')
    expect(windows('--add-dir C:\\Users\\me\\code')).toEqual(['--add-dir', 'C:\\Users\\me\\code'])
    expect(windows('--add-dir "\\\\server\\my share"')).toEqual([
      '--add-dir',
      '\\\\server\\my share',
    ])
    expect(windows('--x "say \\"hi\\""')).toEqual(['--x', 'say "hi"'])
    expect(parseHarnessExtraFlags('--name a\\ b', 'darwin')).toEqual(['--name', 'a b'])
  })

  test('refuse anything a shell would read as more than flags', () => {
    for (const text of [
      '--x; rm -rf ~',
      '--x | tee',
      '--x && y',
      '--x > out',
      '--x $(id)',
      '--x `id`',
      '"--x $HOME"',
      "'unclosed",
      'a\nb',
      'a\\',
    ])
      expect(parseHarnessExtraFlags(text)).toBeUndefined()
    expect(parseHarnessExtraFlags(Array.from({ length: 33 }, () => '-x').join(' '))).toBeUndefined()
    expect(parseHarnessExtraFlags(`--x ${'a'.repeat(513)}`)).toBeUndefined()
  })
})

describe('a launch adds', () => {
  test('fullscreen, then skip permissions, then the extra flags', () => {
    const preferences = {
      skipPermissions: true,
      fullscreen: true,
      extraFlags: { antigravity: ['--model', 'x'] },
    }
    expect(harnessTerminalLaunchDefaults('antigravity', undefined, preferences)).toEqual({
      args: [
        '--settings',
        '{"altScreenMode":"always"}',
        '--dangerously-skip-permissions',
        '--model',
        'x',
      ],
      env: {},
    })
    expect(harnessTerminalLaunchDefaults('claude-code', undefined, preferences)).toEqual({
      args: ['--dangerously-skip-permissions'],
      env: { CLAUDE_CODE_NO_FLICKER: '1' },
    })
  })

  test('only fullscreen by default, and nothing once it is off', () => {
    expect(
      harnessTerminalLaunchDefaults('codex', undefined, DEFAULT_HARNESS_LAUNCH_PREFERENCES)
    ).toEqual({ args: ['-c', 'tui.alternate_screen="always"'], env: {} })
    expect(
      harnessTerminalLaunchDefaults('codex', undefined, {
        ...DEFAULT_HARNESS_LAUNCH_PREFERENCES,
        fullscreen: false,
      })
    ).toEqual({ args: [], env: {} })
  })
})

describe('the launch defaults store', () => {
  test('keeps the choices and each family’s flags across reads', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-launch-defaults-'))
    try {
      const store = createHarnessLaunchDefaultsAuthority({ dataDir })
      expect(store.read()).toEqual({
        skipPermissions: false,
        fullscreen: true,
        extraFlags: [],
        version: 0,
      })
      store.write({ skipPermissions: true })
      store.write({ extraFlags: { family: 'codex', flags: ' -m gpt-5.5 ' } })
      store.write({ extraFlags: { family: 'claude-code', flags: '--model opus' } })
      const reopened = createHarnessLaunchDefaultsAuthority({ dataDir })
      expect(reopened.read()).toEqual({
        skipPermissions: true,
        fullscreen: true,
        extraFlags: [
          { family: 'claude-code', flags: '--model opus' },
          { family: 'codex', flags: '-m gpt-5.5' },
        ],
        version: 3,
      })
      expect(reopened.preferences().extraFlags).toEqual({
        'claude-code': ['--model', 'opus'],
        codex: ['-m', 'gpt-5.5'],
      })
      // Empty text clears a family's flags.
      reopened.write({ extraFlags: { family: 'codex', flags: '' } })
      expect(reopened.read().extraFlags).toEqual([{ family: 'claude-code', flags: '--model opus' }])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
