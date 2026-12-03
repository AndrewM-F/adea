// Feedback 2026-12-02: "I should be able to resize the thread sidebar just like any other."
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const {
  AGENT_THREADS_DEFAULT_WIDTH,
  AGENT_THREADS_MIN_WIDTH,
  AGENT_THREADS_WIDTH_STORAGE_KEY,
  agentThreadsMaxWidth,
  clampAgentThreadsWidth,
  persistAgentThreadsWidth,
  readAgentThreadsWidth,
} = await import('../../src/agent-threads-width')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('the Threads width is bounded by its minimum and by 60% of the window', () => {
  expect(clampAgentThreadsWidth(100)).toBe(AGENT_THREADS_MIN_WIDTH)
  expect(clampAgentThreadsWidth(400, 1000)).toBe(400)
  expect(clampAgentThreadsWidth(900, 1000)).toBe(600)
  expect(agentThreadsMaxWidth(300)).toBe(AGENT_THREADS_MIN_WIDTH)
  expect(clampAgentThreadsWidth(Number.NaN)).toBe(AGENT_THREADS_DEFAULT_WIDTH)
})

test('the width a person drags to is kept on this device', () => {
  window.localStorage.removeItem(AGENT_THREADS_WIDTH_STORAGE_KEY)
  expect(readAgentThreadsWidth()).toBe(AGENT_THREADS_DEFAULT_WIDTH)
  persistAgentThreadsWidth(412.4)
  expect(window.localStorage.getItem(AGENT_THREADS_WIDTH_STORAGE_KEY)).toBe('412')
  expect(readAgentThreadsWidth()).toBe(412)
  window.localStorage.setItem(AGENT_THREADS_WIDTH_STORAGE_KEY, 'wide')
  expect(readAgentThreadsWidth()).toBe(AGENT_THREADS_DEFAULT_WIDTH)
})
