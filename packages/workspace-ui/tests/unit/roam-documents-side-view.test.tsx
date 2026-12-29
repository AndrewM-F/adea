import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { RoamAgentOps } from '../../src/roam/areas'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RoamAgentView } = await import('../../src/roam/agent-view')
const { fakeRoam } = await import('./roam-fake')
const { chooseHeaderOption } = await import('./header-options')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => dispose?.())
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const press = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click()

test('Documents opens beside the conversation and reads the session shown', async () => {
  const { roam, watches, live } = fakeRoam<RoamAgentOps>({
    'roam.identity': () => ({ personId: 'me' }),
  })
  dispose = render(
    () => <RoamAgentView roam={roam} session="s1" conversation="1" title="T" />,
    document.body
  )
  expect(watches.some(({ op }) => op === 'documents.list')).toBe(false)
  await chooseHeaderOption('documents')
  await until(() => live('documents.list').length === 1, 'the documents')
  expect(live('documents.list')[0]!.input).toEqual({ workspace: 's1' })
  press('Close documents')
  await until(() => live('documents.list').length === 0, 'the documents to close')
})
