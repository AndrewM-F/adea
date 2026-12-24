import { expect, test } from 'bun:test'
import { createEffect, createMemo, createRoot, createSignal, flush } from 'solid-js'

import { createTaskAgentRunner } from '../../src/task-agent-runner'
import { publishTaskRunNotes, taskRunNote } from '../../src/task-run-notes'

test('a shell closes without a throw while its runner is live, and its notes go with it', () => {
  const [shown, setShown] = createSignal(true)
  publishTaskRunNotes(new Map([['t', { tone: 'progress', text: 'Starting' }]]))
  flush()
  expect(taskRunNote('t')?.text).toBe('Starting')

  const dispose = createRoot((stop) => {
    // The shell under a condition, as the desktop entry mounts it: signing in closes it.
    const shell = createMemo(() => {
      if (!shown()) return false
      createTaskAgentRunner({
        client: {} as never,
        confirmPayer: async () => true,
        enabled: () => false,
        workspaceId: () => 'w',
        tasks: () => [],
        lead: () => undefined,
        refresh: () => undefined,
        onNotes: publishTaskRunNotes,
      })
      return true
    })
    createEffect(shell, () => undefined)
    return stop
  })
  flush()
  setShown(false)
  expect(() => flush()).not.toThrow()
  expect(taskRunNote('t')).toBeUndefined()
  dispose()
})
