import { expect, test } from 'bun:test'

import type { NoticeOpenTarget } from '@adea-ai/workspace-ui/platform'
import { promisesSettled } from '../../../packages/dev-view/tests/until'
import { createNoticeOpens } from '../src/lib/desktop-notice-opens'

const SESSION: NoticeOpenTarget = { kind: 'session', runtimeSessionId: 'session-1' }

/** The shell's half: it holds one place and gives it once. */
function shell() {
  const listeners = new Set<() => void>()
  let pending: NoticeOpenTarget | null = null
  return {
    listeners,
    click(target: NoticeOpenTarget) {
      pending = target
      for (const listener of listeners) listener()
    },
    service: createNoticeOpens({
      invoke: async () => {
        const target = pending
        pending = null
        return target
      },
      listen: async (_event, handler) => {
        listeners.add(handler)
        return () => listeners.delete(handler)
      },
    }),
  }
}

test('a clicked notice opens its place once, also one clicked before the window was up', async () => {
  const desktop = shell()
  desktop.click(SESSION)
  const opened: NoticeOpenTarget[] = []
  const stop = desktop.service.watch((target) => opened.push(target))
  await promisesSettled()
  expect(opened).toEqual([SESSION])

  desktop.click({ kind: 'machines' })
  await promisesSettled()
  expect(opened).toEqual([SESSION, { kind: 'machines' }])

  stop()
  expect(desktop.listeners.size).toBe(0)
})

test('a workspace that closed before the shell answered opens nothing', async () => {
  const desktop = shell()
  const opened: NoticeOpenTarget[] = []
  const stop = desktop.service.watch((target) => opened.push(target))
  stop()
  await promisesSettled()
  expect(desktop.listeners.size).toBe(0)
  desktop.click(SESSION)
  await promisesSettled()
  expect(opened).toEqual([])
})
