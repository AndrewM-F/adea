import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { RoamAgentOps } from '../../src/roam/areas'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { RoamAgentView } = await import('../../src/roam/agent-view')
const { forgetRoamLeft } = await import('../../src/roam/left')
const { fakeRoam } = await import('./roam-fake')
const { until } = await import('./until')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  forgetRoamLeft()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const machine = (id: string) => ({
  machine: id,
  name: id,
  access: 'use',
  agentsWork: true,
  status: 'ready',
})
const agent = (location: object | null, subagents: object[] = []) => ({
  main: '1',
  model: null,
  location,
  subagents,
  archivedSubagents: [],
  may: { send: true, stop: true, configure: true, archive: true },
})

const menuItem = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(
    (each) => each.textContent?.trim() === name
  )

/** Opens a session, presses Files, and answers with the folder that was listed. */
async function open(answer: object | 'refused', conversation = '1') {
  const fake = fakeRoam<RoamAgentOps>(
    { 'roam.identity': () => ({ personId: 'me' }) },
    ({ op, handlers }) => {
      if (op === 'sessions.agent') {
        if (answer === 'refused') handlers.onEnd?.(new RoamError('forbidden'))
        else handlers.onEvent(answer)
      }
      if (op === 'files.machines') handlers.onEvent([machine('desk'), machine('server')])
      if (op === 'files.reach') handlers.onEvent({ home: '/home/sam', access: 'use', folders: [] })
      if (op === 'files.list') handlers.onEvent({ kind: 'read', total: 0, entries: [] })
    }
  )
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <RoamAgentView roam={fake.roam} session="s1" conversation={conversation} title="Fix it" />
      ),
      root
    )
  )
  expect(fake.watches.some(({ op }) => op.startsWith('files.'))).toBe(false)
  const trigger = root.querySelector<HTMLButtonElement>('button[aria-label="More options"]')!
  trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  trigger.click()
  await until(() => menuItem('Files') !== undefined)
  const target = menuItem('Files')!
  target.focus()
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await until(() => fake.live('files.list').length > 0)
  return { fake, root, input: fake.live('files.list')[0]!.input }
}

test('files open on the machine and in the folder where the agent works', async () => {
  const { fake, input } = await open(agent({ machine: 'server', folder: '/srv/shop' }))
  expect(input).toMatchObject({ workspace: 's1', machine: 'server', path: '/srv/shop' })

  // Only the place it opens at is read; the agent moving on takes nothing away. The session view
  // itself keeps following the agent.
  await until(() => fake.live('sessions.agent').length === 1)
  expect(fake.live('files.list').map((each) => each.input.path)).toEqual(['/srv/shop'])
})

test('a subagent shows its own folder', async () => {
  const worker = { conversation: '2', location: { machine: 'server', folder: '/srv/copy' } }
  const { input } = await open(agent({ machine: 'server', folder: '/srv/shop' }, [worker]), '2')
  expect(input.path).toBe('/srv/copy')
})

test('without a known place the files open at the start of the first machine', async () => {
  expect((await open(agent(null))).input).toMatchObject({ machine: 'desk', path: '/home/sam' })
  expect((await open('refused')).input).toMatchObject({ machine: 'desk', path: '/home/sam' })
})
