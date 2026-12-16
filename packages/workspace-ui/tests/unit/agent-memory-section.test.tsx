/**
 * An Agent's memory in its Customize dialog: the saved facts are listed, a new fact is saved
 * once per draft (a retry reuses its key), and Forget removes one fact.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiAgentMemoryEntry } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { AgentMemorySection } = await import('../../src/agent-memory-section')
const { until } = await import('./until')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agent = {
  id: 'agent-ada',
  name: 'Ada',
  keepsMemory: true,
} as AgentSummary

const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (candidate) =>
      candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label
  )

test('lists, saves and forgets an Agent’s facts', async () => {
  let entries: ApiAgentMemoryEntry[] = [
    { id: 'm1', agentId: 'agent-ada', text: 'The launch is on Friday', createdAt: '2026-12-14' },
  ]
  const keys: string[] = []
  let failNextSave = true
  const service = {
    list: async () => entries,
    save: async (_agentId: string, text: string, requestId: string) => {
      keys.push(requestId)
      if (failNextSave) {
        failNextSave = false
        throw new Error('offline')
      }
      entries = [...entries, { id: 'm2', agentId: 'agent-ada', text, createdAt: '2026-12-14' }]
      return entries
    },
    forget: async (_agentId: string, entryId: string) => {
      entries = entries.filter((entry) => entry.id !== entryId)
      return entries
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  mounted.push(render(() => <AgentMemorySection agent={agent} service={service} />, host))

  await until(() => host.textContent?.includes('The launch is on Friday') ?? false, 'saved fact')

  const textarea = host.querySelector('textarea')!
  textarea.value = 'Prefers short answers'
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => button('Remember')?.disabled === false, 'Remember enabled')
  button('Remember')!.click()
  await until(
    () => recordedTitles().includes('Memory could not be updated. Try again.'),
    'save error toast'
  )
  expect(host.textContent).not.toContain('could not be updated')
  button('Remember')!.click()
  await until(() => host.textContent?.includes('Prefers short answers') ?? false, 'new fact')
  expect(keys).toHaveLength(2)
  expect(keys[0]).toBe(keys[1])
  expect(textarea.value).toBe('')

  const forget = [...host.querySelectorAll('button[aria-label="Forget"]')][0] as HTMLButtonElement
  forget.click()
  await until(() => !host.textContent?.includes('The launch is on Friday'), 'forgotten fact')
  expect(entries.map((entry) => entry.text)).toEqual(['Prefers short answers'])
})
