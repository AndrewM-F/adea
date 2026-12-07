import { describe, expect, test } from 'bun:test'
import { createRoot, createSignal } from 'solid-js'

import {
  agentExitPlan,
  cliAgentForHarness,
  detectCliAgent,
  runningCliAgent,
} from '../src/terminal/agents'
import { sandboxPaneRuntime } from '../src/execution/sandbox-session'
import type { DevRuntimeService } from '../src/platform'
import {
  createHarnessList,
  listLaunchableHarnesses,
  type LaunchableHarness,
} from '../src/terminal/harness-launch'
import {
  reportTerminalAgent,
  reportTerminalCommand,
  runningSessionAgent,
  runningTerminalAgent,
  runningTerminalCommand,
} from '../src/terminal/running-agents'
import { harnessLaunchTarget } from '../src/terminal/toolbar-menus'

const claude: LaunchableHarness = { id: 'claude-code', name: 'Claude Code', command: 'claude' }
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('launch menu agents', () => {
  test('an empty answer is asked again before the menu says there are none', async () => {
    const answers: (readonly LaunchableHarness[])[] = [[], [claude]]
    let calls = 0
    // Writes happen outside the root: Solid 2 forbids writing from inside an owned scope.
    const [open, setOpen] = createSignal(false)
    const { list, dispose } = createRoot((disposeRoot) => ({
      list: createHarnessList(open, () => async () => answers[calls++] ?? [], [5, 5]),
      dispose: disposeRoot,
    }))
    setOpen(true)
    await tick(1)
    // The host answered nothing yet: still looking, not "none".
    expect(list.loading()).toBe(true)
    await tick(20)
    expect(list.harnesses()).toEqual([claude])
    expect(list.loading()).toBe(false)
    expect(calls).toBe(2)
    dispose()
  })

  test('a machine with no agents says so after the retries', async () => {
    let calls = 0
    const [open, setOpen] = createSignal(false)
    const { list, dispose } = createRoot((disposeRoot) => ({
      list: createHarnessList(
        open,
        () => async () => {
          calls++
          return []
        },
        [5, 5]
      ),
      dispose: disposeRoot,
    }))
    setOpen(true)
    await tick(40)
    expect(calls).toBe(3)
    expect(list.harnesses()).toEqual([])
    expect(list.loading()).toBe(false)
    dispose()
  })
})

// #344 Q08: a harness picked in a Sandbox session's pane typed `pi` into the guest's shell. The
// pane's runtime refuses harness reads with the documented label, and the menu shows it instead
// of a list: nothing can be picked, so nothing is typed.
test('a Sandbox pane lists no harnesses and says Unavailable in Sandbox', async () => {
  const sent: string[] = []
  const host = {
    execute: async (command: { operation: string; requestId: string }) => {
      sent.push(command.operation)
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value: { items: [{ family: 'pi', displayName: 'Pi' }] },
      }
    },
  } as unknown as DevRuntimeService
  const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' } as never
  const guestPane = sandboxPaneRuntime(host)
  expect(sandboxPaneRuntime(host)).toBe(guestPane)
  // The host pane lists Pi; the guest pane refuses before the host is asked.
  expect(
    (await listLaunchableHarnesses({ execute: (c) => host.execute(c), scope })).map(
      (harness) => harness.id
    )
  ).toEqual(['pi'])
  const refused = listLaunchableHarnesses({ execute: (c) => guestPane.execute(c), scope })
  await expect(refused).rejects.toThrow('Unavailable in Sandbox')
  expect(sent).toEqual(['dev.harness.inventory'])

  const [open, setOpen] = createSignal(false)
  const { list, dispose } = createRoot((disposeRoot) => ({
    list: createHarnessList(
      open,
      () => () => listLaunchableHarnesses({ execute: (c) => guestPane.execute(c), scope }),
      [5, 5]
    ),
    dispose: disposeRoot,
  }))
  setOpen(true)
  await tick(5)
  expect(list.harnesses()).toEqual([])
  expect(list.loading()).toBe(false)
  expect(list.unavailable()).toBe('Unavailable in Sandbox')
  // Refused once, not asked again: a refusal is the answer.
  expect(sent).toEqual(['dev.harness.inventory'])
  dispose()
})

// Mac check of !885: End Codex typed /quit into Codex's command palette, whose completion ran the
// highlighted entry (session resume) instead. A TUI quits on Ctrl+C pressed twice.
test('End quits a TUI with Ctrl+C presses, a line prompt with its command, else Ctrl+D', () => {
  for (const id of ['codex', 'claude-code', 'gemini', 'opencode'])
    expect(agentExitPlan(id)).toEqual({ steps: ['\x03', '\x03', '\x03'], gapMs: 250 })
  expect(agentExitPlan('aider')).toEqual({ steps: ['/exit', '\r'], gapMs: 30 })
  expect(agentExitPlan('pi')).toEqual({ steps: ['\x04'], gapMs: 0 })
  expect(agentExitPlan('constructor')).toEqual({ steps: ['\x04'], gapMs: 0 })
})

// Mac check of !885: the host typed Claude by its versioned install path, which named no agent.
test('a versioned or platform-named install path names its agent', () => {
  const claudeCode = { id: 'claude-code', name: 'Claude Code' }
  const codex = { id: 'codex', name: 'Codex' }
  expect(detectCliAgent('/Users/me/.local/share/claude/versions/2.1.334')).toEqual(claudeCode)
  expect(detectCliAgent('/Users/me/.local/share/claude/versions/2.1.334 --model sonnet')).toEqual(
    claudeCode
  )
  expect(detectCliAgent('env CODEX_HOME=/tmp/x /opt/codex/versions/v0.5.0-beta.1')).toEqual(codex)
  expect(detectCliAgent('/opt/homebrew/lib/codex-aarch64-apple-darwin')).toEqual(codex)
  expect(detectCliAgent('/Users/me/.gemini-cli/1.0.0')).toEqual({
    id: 'gemini',
    name: 'Gemini CLI',
  })
  // A version-named file outside an agent's folder, or any other file in one, is not an agent.
  expect(detectCliAgent('/usr/local/node/versions/22.1.0')).toBeUndefined()
  expect(detectCliAgent('/Users/claude/bin/ls')).toBeUndefined()
  expect(detectCliAgent('/opt/claude/bin/codexify')).toBeUndefined()
  expect(detectCliAgent('constructor')).toBeUndefined()
})

test('what a terminal runs is kept by terminal id until it stops', () => {
  reportTerminalCommand('t1', 'bun run dev')
  expect(runningTerminalCommand('t1')).toBe('bun run dev')
  reportTerminalCommand('t1', undefined)
  expect(runningTerminalCommand('t1')).toBeUndefined()
  expect(runningTerminalCommand(undefined)).toBeUndefined()
})

// Dec 2 feedback: with an agent running, the launch menu still launches agents, in a new terminal.
test('a pick runs here at an idle prompt, else in a new terminal, else nowhere', () => {
  const ran: string[] = []
  const here = (harness: LaunchableHarness) => ran.push(`here ${harness.command}`)
  const beside = (harness: LaunchableHarness) => ran.push(`new ${harness.command}`)
  harnessLaunchTarget({ onLaunchHarness: here, onLaunchHarnessInNewTerminal: beside })?.(claude)
  // An agent (or any command) runs here: the prompt is not offered, a new terminal is.
  harnessLaunchTarget({ onLaunchHarnessInNewTerminal: beside })?.(claude)
  expect(ran).toEqual(['here claude', 'new claude'])
  expect(harnessLaunchTarget({})).toBeUndefined()
})

test('a harness family names the agent ADEA knows, else the host’s name', () => {
  expect(cliAgentForHarness('claude-code', 'Anything')).toEqual({
    id: 'claude-code',
    name: 'Claude Code',
  })
  expect(cliAgentForHarness('newcomer', 'Newcomer CLI')).toEqual({
    id: 'newcomer',
    name: 'Newcomer CLI',
  })
})

// Dec 2 feedback: a session tab shows the agent running in its terminals.
test("a session's running agent is kept by terminal until it quits or the terminal ends", () => {
  const codex = { id: 'codex', name: 'Codex' }
  reportTerminalAgent('t-agent', codex, 'session-a')
  expect(runningTerminalAgent('t-agent')).toEqual(codex)
  expect(runningSessionAgent(['session-b', 'session-a'])).toEqual(codex)
  expect(runningSessionAgent(['session-b'])).toBeUndefined()
  expect(runningSessionAgent([])).toBeUndefined()
  reportTerminalAgent('t-agent', undefined)
  expect(runningTerminalAgent('t-agent')).toBeUndefined()
  expect(runningSessionAgent(['session-a'])).toBeUndefined()
})

// Dec 2 feedback: the new session's harness runs inside the login shell, so quitting it returns to
// that shell; the toolbar follows the harness while it runs there and the shell after.
test('the host’s harness names the running agent until it quits back to its shell', () => {
  const claudeCode = { id: 'claude-code', name: 'Claude Code' }
  // A versioned executable the command line does not recognise.
  const harnessBlock = { state: 'running', command: '/home/me/.local/share/claude/versions/2.1.0' }
  // An older host: the harness is the terminal's program and no shell reports anything.
  expect(runningCliAgent({ block: undefined, shellReports: false, program: claudeCode })).toEqual(
    claudeCode
  )
  // A pane that attached mid-run and has seen no prompt or command since: the host's run names it.
  expect(runningCliAgent({ block: undefined, shellReports: true, program: claudeCode })).toEqual(
    claudeCode
  )
  expect(runningCliAgent({ block: undefined, shellReports: true })).toBeUndefined()
  // A newer host: at the shell's first prompt nothing runs yet, then the harness does.
  expect(
    runningCliAgent({ block: { state: 'prompt' }, shellReports: true, program: claudeCode })
  ).toBeUndefined()
  expect(runningCliAgent({ block: harnessBlock, shellReports: true, program: claudeCode })).toEqual(
    claudeCode
  )
  // A recognised command line names its own agent.
  expect(
    runningCliAgent({
      block: { state: 'running', command: 'codex' },
      shellReports: true,
      program: claudeCode,
    })
  ).toEqual({ id: 'codex', name: 'Codex' })
  // After it quit (no program any more), the shell's reports alone decide: the versioned path
  // still names Claude while it runs, a plain command names nothing.
  expect(runningCliAgent({ block: harnessBlock, shellReports: true })).toEqual(claudeCode)
  expect(runningCliAgent({ block: { state: 'prompt' }, shellReports: true })).toBeUndefined()
  expect(runningCliAgent({ block: { state: 'running', command: 'ls' }, shellReports: true })).toBe(
    undefined
  )
})
