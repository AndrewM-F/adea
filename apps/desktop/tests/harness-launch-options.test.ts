// The model and reasoning level of a harness launch, as the flags each harness's own CLI takes.
// The flags were checked against the real CLIs (claude --help, codex's config schema, pi --help);
// these tests pin that the host builds exactly those, refuses a value the CLI would not take, and
// that the flags reach a really spawned process on each path: the Claude stream lane and the
// credential-injecting terminal launcher.
import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  harnessEffortLevels,
  TERMINAL_MODEL_FAMILIES,
} from '../../../packages/types/src/harness-launch-options'
import { createClaudeStreamDriver } from '../shell/src/dev-runtime/harness/claude-stream-driver'
import {
  checkLaunchOptions,
  harnessInitialPromptArgs,
  harnessLaunchArgs,
  harnessTerminalFullscreenDefaults,
} from '../shell/src/dev-runtime/harness/launch-options'
import { harnessCommandLine } from '../shell/src/dev-runtime/terminal/harness-in-shell'
import { prepareCredentialLaunch } from '../shell/src/dev-runtime/terminal/launch-credential'

describe('harness launch flags', () => {
  test('each family takes the model and level through its own flags', () => {
    const options = { modelId: 'a-model', effort: 'high' }
    expect(harnessLaunchArgs('claude-code', options)).toEqual([
      '--model',
      'a-model',
      '--effort',
      'high',
    ])
    expect(harnessLaunchArgs('codex', options)).toEqual([
      '-m',
      'a-model',
      '-c',
      'model_reasoning_effort="high"',
    ])
    expect(harnessLaunchArgs('pi', options)).toEqual(['--model', 'a-model', '--thinking', 'high'])
  })

  test('a launch that names neither stays the bare harness, and opencode takes only a model', () => {
    for (const family of ['claude-code', 'codex', 'pi', 'opencode'])
      expect(harnessLaunchArgs(family, {})).toEqual([])
    expect(harnessLaunchArgs('opencode', { modelId: 'x/y' })).toEqual(['--model', 'x/y'])
    expect(harnessLaunchArgs(undefined, { modelId: 'x' })).toEqual([])
  })

  test('a harness whose --model takes the ids it lists over ACP gets the chosen one', () => {
    for (const family of ['auggie', 'copilot', 'cursor', 'gemini', 'kilo'])
      expect([family, harnessLaunchArgs(family, { modelId: 'a-model' })]).toEqual([
        family,
        ['--model', 'a-model'],
      ])
  })

  test('every family the shared list names gets the model, and a recorded model never stops another', () => {
    for (const family of TERMINAL_MODEL_FAMILIES)
      expect([family, harnessLaunchArgs(family, { modelId: 'a-model' })]).toEqual([
        family,
        [family === 'codex' ? '-m' : '--model', 'a-model'],
      ])
    for (const family of ['goose', 'kiro', 'hermes', 'antigravity', 'devin', 'qwen']) {
      expect(checkLaunchOptions(family, { modelId: 'a-model' })).toEqual({ ok: true })
      expect(harnessLaunchArgs(family, { modelId: 'a-model' })).toEqual([])
    }
  })

  test('only the levels a family takes are offered, and only those pass', () => {
    expect(harnessEffortLevels('claude-code')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(harnessEffortLevels('codex')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
    expect(harnessEffortLevels('pi')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(harnessEffortLevels('opencode')).toEqual([])
    expect(checkLaunchOptions('claude-code', { effort: 'max' })).toEqual({ ok: true })
    // Codex takes whatever level its models advertise; one no Codex model has is refused.
    expect(checkLaunchOptions('codex', { effort: 'ultra' })).toEqual({ ok: true })
    expect(checkLaunchOptions('codex', { effort: 'extreme' })).toMatchObject({ ok: false })
    expect(checkLaunchOptions('pi', { effort: 'max' })).toMatchObject({ ok: false })
    expect(harnessLaunchArgs('codex', { effort: 'ultra' })).toEqual([
      '-c',
      'model_reasoning_effort="ultra"',
    ])
    expect(checkLaunchOptions('opencode', { effort: 'low' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('no reasoning level'),
    })
    expect(checkLaunchOptions('pi', { effort: '' })).toMatchObject({ ok: false })
  })

  test('a model name that could be read as a flag or a second argument is refused', () => {
    for (const modelId of ['--yolo', '-m', 'two words', 'a\0b', 'x;rm', '', 'a'.repeat(300)])
      expect(checkLaunchOptions('claude-code', { modelId })).toMatchObject({ ok: false })
    for (const modelId of ['sonnet', 'claude-opus-4-1', 'openai/gpt-5', 'sonnet:high', 'gpt-5.1@x'])
      expect(checkLaunchOptions('claude-code', { modelId })).toEqual({ ok: true })
  })
})

describe('the first prompt on the command line', () => {
  test('a prompt stays one argument that is no flag, file or command', () => {
    for (const family of ['claude-code', 'codex', 'pi'])
      expect(harnessInitialPromptArgs(family, '- one\n- two')).toEqual([' - one\n- two'])
    expect(harnessInitialPromptArgs('pi', '@notes.md please')).toEqual([' @notes.md please'])
    expect(harnessInitialPromptArgs('codex', 'resume')).toEqual([' resume'])
    // A slash command, and an ordinary message, stay as they are.
    expect(harnessInitialPromptArgs('claude-code', '/init')).toEqual(['/init'])
    expect(harnessInitialPromptArgs('codex', 'resume the work')).toEqual(['resume the work'])
    expect(harnessInitialPromptArgs('gemini', '- one')).toEqual(['--prompt-interactive=- one'])
    expect(harnessInitialPromptArgs('opencode', '- one')).toEqual(['--prompt=- one'])
    // OpenCode's parser takes off quotes that open and close the value.
    expect(harnessInitialPromptArgs('opencode', '"one" and\n"two"')).toEqual([
      '--prompt= "one" and\n"two"',
    ])
    expect(harnessInitialPromptArgs('opencode', '"one" and two')).toEqual([
      '--prompt="one" and two',
    ])
  })

  test('a NUL is left out, and a harness that takes no prompt there gets none', () => {
    expect(harnessInitialPromptArgs('pi', 'one\0 two')).toEqual(['one two'])
    expect(harnessInitialPromptArgs('pi', '\0')).toBeUndefined()
    expect(harnessInitialPromptArgs('antigravity', 'one')).toBeUndefined()
    expect(harnessInitialPromptArgs(undefined, 'one')).toBeUndefined()
  })
})

describe('terminal fullscreen TUI defaults', () => {
  test('applies per-launch fullscreen flags or env for families that expose one', () => {
    expect(harnessTerminalFullscreenDefaults('claude-code')).toEqual({
      args: [],
      env: { CLAUDE_CODE_NO_FLICKER: '1' },
    })
    expect(harnessTerminalFullscreenDefaults('codex')).toEqual({
      args: ['-c', 'tui.alternate_screen="always"'],
      env: {},
    })
    expect(harnessTerminalFullscreenDefaults('antigravity')).toEqual({
      args: ['--settings', '{"altScreenMode":"always"}'],
      env: {},
    })
    expect(harnessTerminalFullscreenDefaults('hermes')).toEqual({
      args: [],
      env: { HERMES_TUI: '1' },
    })
    expect(harnessTerminalFullscreenDefaults('kiro')).toEqual({
      args: [],
      env: { KIRO_CHAT_UI: 'tui' },
    })
  })

  test('leaves already-fullscreen, config-only, inline-only, and unknown families bare', () => {
    for (const family of [
      'pi',
      'opencode',
      'kilo',
      'copilot',
      'auggie',
      'qwen',
      'devin',
      'gemini',
      'cursor',
      'goose',
      undefined,
    ]) {
      expect(harnessTerminalFullscreenDefaults(family)).toEqual({ args: [], env: {} })
    }
  })

  test('shell-quotes fullscreen flags and scopes fullscreen env to the harness command', () => {
    const claude = harnessTerminalFullscreenDefaults('claude-code')
    expect(
      harnessCommandLine({ executable: '/opt/bin/claude', args: claude.args, env: claude.env })
    ).toBe('CLAUDE_CODE_NO_FLICKER=1 /opt/bin/claude')

    const agy = harnessTerminalFullscreenDefaults('antigravity')
    expect(harnessCommandLine({ executable: '/opt/bin/agy', args: agy.args, env: agy.env })).toBe(
      `/opt/bin/agy --settings '{"altScreenMode":"always"}'`
    )

    const codex = harnessTerminalFullscreenDefaults('codex')
    expect(
      harnessCommandLine({ executable: '/opt/bin/codex', args: codex.args, env: codex.env })
    ).toBe(`/opt/bin/codex -c 'tui.alternate_screen="always"'`)
  })
})

describe('the flags reach a real process', () => {
  test('the Claude stream lane starts claude with --model and --effort', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-launch-options-'))
    try {
      // A stand-in `claude` that answers its first message with the argv it was started with.
      const stub = join(dir, 'claude')
      writeFileSync(
        stub,
        `#!/bin/sh
read -r line
args=$(printf '%s ' "$@")
printf '{"type":"stream_event","api_message_id":"m","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"%s"}}}\\n' "$args"
printf '{"type":"result","stop_reason":"end_turn"}\\n'
`
      )
      chmodSync(stub, 0o755)
      const driver = createClaudeStreamDriver()
      const installation = {
        id: 'inst',
        executableIdentity: stub,
        executableLabel: 'claude',
        acpAvailability: 'available' as const,
        family: 'claude-code',
        auth: 'ready' as const,
        health: 'healthy' as const,
        capabilities: [],
      }
      const run = async (launch: { modelId?: string; effort?: string }, id: string) => {
        const spawned = await driver.spawn({
          connectionId: id,
          runtimeSessionId: 's',
          installation,
          cwd: dir,
          ...launch,
        })
        expect(spawned.ok).toBe(true)
        let text = ''
        const done = new Promise<void>((resolve) => {
          driver.subscribeUpdates!({
            connectionId: id,
            processIdentity: 'x',
            harnessRunId: 'r',
            onUpdate: (update) => {
              const record = update as { sessionUpdate?: string; content?: { text?: string } }
              if (record.sessionUpdate === 'agent_message_chunk') text += record.content?.text ?? ''
              if (record.sessionUpdate === 'prompt_response') resolve()
            },
          })
        })
        await driver.deliverPrompt!({
          connectionId: id,
          processIdentity: 'x',
          harnessRunId: 'r',
          prompt: 'hi',
        })
        await done
        await driver.close({ connectionId: id, processIdentity: 'x' })
        return text
      }
      const started = await run({ modelId: 'sonnet', effort: 'xhigh' }, 'c1')
      expect(started).toContain('--model sonnet')
      expect(started).toContain('--effort xhigh')
      // The fixed stream flags stay, and a launch that names nothing adds nothing.
      expect(started).toContain('--output-format stream-json')
      const bare = await run({}, 'c2')
      expect(bare).not.toContain('--model')
      expect(bare).not.toContain('--effort')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a terminal launched with a workspace account keeps its flags after the credential', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-launch-credential-'))
    try {
      const harness = join(dir, 'harness')
      const out = join(dir, 'out')
      writeFileSync(harness, `#!/bin/sh\nprintf '%s|%s' "$ACCOUNT_KEY" "$*" > "${out}"\n`)
      chmodSync(harness, 0o755)
      const launch = await prepareCredentialLaunch({
        runtimeRoot: dir,
        envKey: 'ACCOUNT_KEY',
        executable: harness,
        args: ['--model', 'm1', '--thinking', 'high'],
      })
      // The secret rides the pipe, never argv; the flags follow the executable.
      expect(launch.argv.join(' ')).not.toContain('s3cret')
      const child = Bun.spawn([...launch.argv], { stdout: 'ignore', stderr: 'ignore' })
      await launch.deliver('s3cret')
      await child.exited
      expect(await Bun.file(out).text()).toBe('s3cret|--model m1 --thinking high')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
