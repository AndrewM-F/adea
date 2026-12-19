// Feedback 2026-12-02: "I should be able to resize the thread sidebar just like any other."
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const {
  AGENT_TASKS_DEFAULT_WIDTH,
  AGENT_TASKS_MIN_WIDTH,
  AGENT_TASKS_WIDTH_STORAGE_KEY,
  agentTasksMaxWidth,
  clampAgentTasksWidth,
  persistAgentTasksWidth,
  readAgentTasksWidth,
} = await import('../../src/agent-tasks-width')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('the Threads width is bounded by its minimum and by 60% of the window', () => {
  expect(clampAgentTasksWidth(100)).toBe(AGENT_TASKS_MIN_WIDTH)
  expect(clampAgentTasksWidth(400, 1000)).toBe(400)
  expect(clampAgentTasksWidth(900, 1000)).toBe(600)
  expect(agentTasksMaxWidth(300)).toBe(AGENT_TASKS_MIN_WIDTH)
  expect(clampAgentTasksWidth(Number.NaN)).toBe(AGENT_TASKS_DEFAULT_WIDTH)
})

test('the width a person drags to is kept on this device', () => {
  window.localStorage.removeItem(AGENT_TASKS_WIDTH_STORAGE_KEY)
  expect(readAgentTasksWidth()).toBe(AGENT_TASKS_DEFAULT_WIDTH)
  persistAgentTasksWidth(412.4)
  expect(window.localStorage.getItem(AGENT_TASKS_WIDTH_STORAGE_KEY)).toBe('412')
  expect(readAgentTasksWidth()).toBe(412)
  window.localStorage.setItem(AGENT_TASKS_WIDTH_STORAGE_KEY, 'wide')
  expect(readAgentTasksWidth()).toBe(AGENT_TASKS_DEFAULT_WIDTH)
})
