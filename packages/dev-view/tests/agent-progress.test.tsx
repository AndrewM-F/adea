import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { AgentProgress } = await import('@adea-ai/app-ui/components/agent-progress')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const line = () => document.querySelector('.workspace-agent-progress__line')?.textContent

test('a wait reads as thinking, then changes, and never claims to be nearly done', () => {
  jest.useFakeTimers()
  const since = Date.now()
  dispose = render(() => <AgentProgress since={since} />, document.body)
  const lines: (string | undefined)[] = []
  for (let turn = 0; turn < 8; turn += 1) {
    lines.push(line())
    jest.advanceTimersByTime(5_000)
    flush()
  }
  expect(lines).toEqual([
    'Thinking…',
    'Working on it…',
    'Looking into it…',
    'Putting it together…',
    'Still thinking…',
    'Still working on it…',
    'Taking a little longer…',
    'Still thinking…',
  ])
  expect(document.body.textContent).toContain('40s')
})

test('a screen reader finds one steady name, not the changing lines', () => {
  dispose = render(() => <AgentProgress label="Waiting for Scout" />, document.body)
  const read = [...document.querySelectorAll('[data-slot="agent-progress"] > :not([aria-hidden])')]
  expect(read.map((node) => node.textContent)).toEqual(['Waiting for Scout'])
})
