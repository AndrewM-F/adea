import { describe, expect, test } from 'bun:test'
import { createRoot, createSignal } from 'solid-js'

import { agentExitInput } from '../src/terminal/agents'
import { createHarnessList, type LaunchableHarness } from '../src/terminal/harness-launch'
import { reportTerminalCommand, runningTerminalCommand } from '../src/terminal/running-agents'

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

test('each agent gets the exit it documents, Ctrl+D otherwise', () => {
  expect(agentExitInput('claude-code')).toBe('/exit\r')
  expect(agentExitInput('codex')).toBe('/quit\r')
  expect(agentExitInput('pi')).toBe('\x04')
})

test('what a terminal runs is kept by terminal id until it stops', () => {
  reportTerminalCommand('t1', 'bun run dev')
  expect(runningTerminalCommand('t1')).toBe('bun run dev')
  reportTerminalCommand('t1', undefined)
  expect(runningTerminalCommand('t1')).toBeUndefined()
  expect(runningTerminalCommand(undefined)).toBeUndefined()
})
