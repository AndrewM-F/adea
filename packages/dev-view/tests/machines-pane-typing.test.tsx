// The machine lists, ssh's questions and the nearby machines are read again every few seconds, each
// read with new objects. What the person is typing in a row of one of them stays. The DOM is
// registered before Solid loads because its browser build decides what it is when it is imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { AskpassPrompt, Machine, NearbyMachines } from '@adea-ai/types/dev-runtime'

import { promisesSettled } from './until'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { MachinesPane } = await import('../src/machines/machines-pane')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function noop(): void {}

const machine = (name: string, state: Machine['state']): Machine => ({
  name,
  hostname: `${name}.lan`,
  state,
  version: '0.1.16',
  temporary: false,
})

const question = (id: string): AskpassPrompt => ({
  id,
  machine: 'devbox',
  kind: 'password',
  prompt: 'Password:',
  askedAt: '2026-12-25T00:00:00.000Z',
})

const seen = (): NearbyMachines => ({
  status: 'on',
  items: [
    {
      id: 'nearby-1',
      label: 'Studio',
      machineCode: 'AAAA-BBBB',
      addresses: ['192.0.2.4:3290'],
    } as NearbyMachines['items'][number],
  ],
  observedAt: new Date().toISOString(),
})

function renderPane(variant: 'pane' | 'settings') {
  const [machines, setMachines] = createSignal<readonly Machine[]>([
    machine('devbox', 'connected'),
    machine('other', 'connected'),
  ])
  const [prompts, setPrompts] = createSignal<readonly AskpassPrompt[]>([])
  const [nearby, setNearby] = createSignal<NearbyMachines | undefined>()
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <MachinesPane
        variant={variant}
        machines={machines()}
        roots={[]}
        busy={false}
        add={{ step: 'idle' }}
        gitStatus={() => undefined}
        prompts={prompts()}
        nearby={nearby()}
        onAnswerPrompt={noop}
        onDescribe={noop}
        onPair={noop}
        onPairNearby={noop}
        onStartAdd={noop}
        onApproveHostKey={noop}
        onInstall={noop}
        onCancelAdd={noop}
        onReconnect={noop}
        onRemove={noop}
        onAddRoot={noop}
        onRemoveRoot={noop}
        onCheckGit={noop}
      />
    ),
    container
  )
  return { container, setMachines, setPrompts, setNearby }
}

const field = (name: string) => document.querySelector<HTMLInputElement>(`input[name="${name}"]`)
const click = async (selector: string) => {
  document.querySelector<HTMLElement>(selector)!.click()
  await promisesSettled()
}

for (const variant of ['settings', 'pane'] as const) {
  test(`${variant}: a nickname and a folder being typed survive another machine going offline`, async () => {
    const { container, setMachines } = renderPane(variant)
    await promisesSettled()
    await click('button[aria-label="Edit devbox"]')
    ;[...container.querySelectorAll('button')]
      .find((button) => button.textContent?.trim() === 'Allow a folder')!
      .click()
    await promisesSettled()
    field('nickname')!.value = 'My b'
    field('path')!.value = '/home/me'

    setMachines([machine('devbox', 'connected'), machine('other', 'unreachable')])
    flush()

    expect(container.textContent).toContain(variant === 'settings' ? 'Offline' : 'Unreachable')
    expect(field('nickname')?.value).toBe('My b')
    expect(field('path')?.value).toBe('/home/me')
  })
}

test('a password being typed for ssh survives the next read of its questions', async () => {
  const { setPrompts } = renderPane('settings')
  setPrompts([question('one')])
  await promisesSettled()
  field('secret')!.value = 'hunt'

  setPrompts([question('one')])
  flush()
  expect(field('secret')?.value).toBe('hunt')

  // The next question is its own: nothing typed for the last one carries over.
  setPrompts([question('two')])
  flush()
  expect(field('secret')?.value).toBe('')
})

test('a code being typed for a nearby machine survives the next read of the network', async () => {
  const { setNearby } = renderPane('settings')
  setNearby(seen())
  await promisesSettled()
  await click('button[aria-label="Pair Studio"]')
  ;[...document.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === 'Continue')!
    .click()
  await promisesSettled()
  await click('ul[aria-label="Machines on this network"] button[aria-label="Pair Studio"]')
  const code = field('code')!
  code.value = 'AB12'
  code.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()

  setNearby(seen())
  flush()
  expect(field('code')?.value).toBe('AB12')
})
