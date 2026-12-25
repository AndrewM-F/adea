import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { RoamAgentOps } from '../../src/roam/areas'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RoamAgentView } = await import('../../src/roam/agent-view')
const { fakeRoam } = await import('./roam-fake')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent?.trim()) === name
  )
const send = 'Send the view to the agent'

test('a session opens its boards beside the conversation, and asks its agent only below the limit', async () => {
  const spend = { capUsd: 5, spentUsd: 0, unpricedTokens: 0, state: 'open' }
  const fake = fakeRoam<RoamAgentOps>(
    { 'roam.identity': () => ({ personId: 'me' }) },
    ({ op, handlers }) => {
      if (op === 'canvas.watchBoards') handlers.onEvent([{ board: 'b', name: 'Plan', from: null }])
      if (op === 'canvas.watchBoard') {
        handlers.onEvent({ kind: 'access', live: true, draw: true, clear: true })
        handlers.onEvent({ kind: 'items', reset: true, put: [], gone: [], more: false })
      }
      if (op === 'spend.watch') handlers.onEvent(spend)
    }
  )
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => <RoamAgentView roam={fake.roam} session="s1" conversation="1" title="T" />,
    root
  )
  await until(() => button('Boards, widgets and previews') !== undefined)
  expect(fake.live('canvas.watchBoards')).toHaveLength(0)

  button('Boards, widgets and previews')!.click()
  await until(() => button('Plan') !== undefined)
  expect(fake.live('canvas.watchBoards')[0]?.input).toEqual({ workspace: 's1' })
  button('Plan')!.click()
  await until(() => button(send) !== undefined)
  expect(fake.live('spend.watch')).toHaveLength(2)

  for (const { handlers } of fake.live('spend.watch'))
    handlers.onEvent({ ...spend, spentUsd: 5, state: 'reached' })
  await until(() => button(send) === undefined)

  button('Close boards, widgets and previews')!.click()
  await until(() => fake.live('canvas.watchBoard').length === 0)
  // The one left is the message field's own.
  expect(fake.live('spend.watch')).toHaveLength(1)
})
