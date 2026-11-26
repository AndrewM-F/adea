// The add flow's suggestions: SSH config hosts by alias, tailnet machines by their short name with
// a tailnet mark, and picking a tailnet machine adds it under that name. The DOM is registered
// before Solid loads because its browser build decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { SshConfigHost } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { MachinesPane } = await import('../src/machines/machines-pane')
type MachineDraft = import('../src/machines/machines-controller').MachineDraft

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function noop(): void {}

const HOSTS: SshConfigHost[] = [
  { alias: 'devbox', hostname: '10.0.0.4', port: 22, user: 'dev', known: true },
  {
    alias: 'nas.tail1234.ts.net',
    hostname: 'nas.tail1234.ts.net',
    port: 22,
    known: false,
    source: 'tailscale',
    label: 'nas',
  },
]

test('tailnet machines are suggested by short name and added under it', async () => {
  const started: MachineDraft[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <MachinesPane
        machines={[]}
        roots={[]}
        busy={false}
        add={{ step: 'idle' }}
        configHosts={HOSTS}
        gitStatus={() => undefined}
        onStartAdd={(draft) => started.push(draft)}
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
  const buttons = () => [...container.querySelectorAll('button')]
  buttons()
    .find((button) => button.textContent === 'Add machine')!
    .click()
  await settle()
  const list = container.querySelector('[aria-label="Suggested hosts"]')!
  expect(list).not.toBeNull()
  const rows = [...list.querySelectorAll('li')]
  // Each row reads its name, then where ssh will go.
  expect(rows.map((row) => row.textContent)).toEqual([
    'devboxdev@10.0.0.4',
    'nasnas.tail1234.ts.net',
  ])
  expect(rows[1]!.querySelector('[aria-label="On your tailnet"]')).not.toBeNull()
  expect(rows[0]!.querySelector('[aria-label="On your tailnet"]')).toBeNull()
  rows[1]!.querySelector('button')!.click()
  await settle()
  expect(started).toEqual([{ name: 'nas', host: 'nas.tail1234.ts.net' }])
  dispose()
  container.remove()
})

test('a pairing line pairs instead of connecting, and directly paired machines list with a mark', async () => {
  const paired: Array<[string, string]> = []
  const checked: string[] = []
  const used: Array<string | undefined> = []
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <MachinesPane
        machines={[]}
        direct={[
          {
            id: 'direct-1',
            name: 'studio',
            addresses: ['100.88.1.2:3290'],
            machineCode: 'ABCD-EFGH',
            sessionCode: 'IJKL-MNOP',
            pairedAt: '2026-11-26T00:00:00Z',
            state: 'reachable',
          },
        ]}
        roots={[]}
        busy={false}
        add={{ step: 'idle' }}
        configHosts={HOSTS}
        gitStatus={() => undefined}
        onStartAdd={noop}
        onApproveHostKey={noop}
        onInstall={noop}
        onCancelAdd={noop}
        onReconnect={noop}
        onRemove={noop}
        onAddRoot={noop}
        onRemoveRoot={noop}
        onCheckGit={noop}
        onPair={(invite, name) => paired.push([invite, name])}
        onCheckDirect={(id) => checked.push(id)}
        onRemoveDirect={noop}
        onUseDirect={(id) => used.push(id)}
      />
    ),
    container
  )
  const buttons = () => [...container.querySelectorAll('button')]
  const row = container.querySelector('[aria-label="Paired directly"] li')!
  expect(row.textContent).toContain('studio')
  expect(row.textContent).toContain('Reachable')
  expect(row.textContent).toContain('100.88.1.2:3290')
  buttons()
    .find((button) => button.textContent === 'Check')!
    .click()
  expect(checked).toEqual(['direct-1'])
  buttons()
    .find((button) => button.textContent === 'Run agents here')!
    .click()
  expect(used).toEqual(['direct-1'])

  buttons()
    .find((button) => button.textContent === 'Add machine')!
    .click()
  await settle()
  const field = container.querySelector<HTMLInputElement>('input[name="host"]')!
  field.value = 'adea-pair:ABCDE-FGHJK@100.70.3.4:3290'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  // A pairing line has no SSH suggestions, and the button says what it will do.
  expect(container.querySelector('[aria-label="Suggested hosts"]')).toBeNull()
  const submit = buttons().find((button) => button.type === 'submit')!
  expect(submit.textContent).toBe('Pair')
  submit.click()
  await settle()
  expect(paired).toEqual([['adea-pair:ABCDE-FGHJK@100.70.3.4:3290', '100-70-3-4']])
  dispose()
  container.remove()
})

test('a question ssh asks is answered in a password field that is cleared once sent', async () => {
  const answers: Array<[string, string | undefined]> = []
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <MachinesPane
        machines={[]}
        roots={[]}
        busy={true}
        add={{ step: 'adding', draft: { name: 'lab', host: 'lab' } }}
        gitStatus={() => undefined}
        onStartAdd={noop}
        onApproveHostKey={noop}
        onInstall={noop}
        onCancelAdd={noop}
        onReconnect={noop}
        onRemove={noop}
        onAddRoot={noop}
        onRemoveRoot={noop}
        onCheckGit={noop}
        prompts={[
          {
            id: 'q1',
            machine: 'lab',
            kind: 'passphrase',
            prompt: "Enter passphrase for key '/k':",
            askedAt: '2026-11-01T00:00:00Z',
          },
        ]}
        onAnswerPrompt={(id, secret) => answers.push([id, secret])}
      />
    ),
    container
  )
  await settle()
  const form = container.querySelector<HTMLFormElement>(
    'form[aria-label="Key passphrase for lab"]'
  )!
  expect(form).not.toBeNull()
  expect(form.textContent).toContain("Enter passphrase for key '/k':")
  const field = form.querySelector<HTMLInputElement>('input[name="secret"]')!
  expect(field.type).toBe('password')
  field.value = 'open sesame'
  form.requestSubmit()
  await settle()
  expect(answers).toEqual([['q1', 'open sesame']])
  expect(field.value).toBe('')
  // A busy add does not lock the question it is waiting on.
  ;[...form.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')!.click()
  expect(answers).toEqual([
    ['q1', 'open sesame'],
    ['q1', undefined],
  ])
  dispose()
  container.remove()
})
