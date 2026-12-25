// The Add machine sheet: the four ways in, the direction step, SSH hosts with Add and Add all,
// tailnet machines by their short name, a pairing code, and a machine's nickname and kind. The DOM is registered
// before Solid loads because its browser build decides what it is when it is imported.
import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type {
  AskpassPrompt,
  Machine,
  MachineRoot,
  NearbyMachines,
  SshConfigHost,
} from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { MachinesPane } = await import('../src/machines/machines-pane')
type MachineDraft = import('../src/machines/machines-controller').MachineDraft
type AddStep = import('../src/machines/machines-controller').AddStep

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

/** Every button on the page: the sheet renders into document.body, outside the container. */
const allButtons = () => [...document.body.querySelectorAll('button')]
const clickButton = (text: string) => {
  const button = allButtons().find((candidate) => candidate.textContent?.trim() === text)
  if (!button) throw new Error(`no button "${text}"`)
  button.click()
}
const radio = (label: string) =>
  [...document.body.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) =>
    (item.closest('[data-slot="radio-group-item"]') ?? item.parentElement)?.textContent?.includes(
      label
    )
  )

type PaneOverrides = Partial<Parameters<typeof MachinesPane>[0]>
function renderPane(overrides: PaneOverrides = {}) {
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
        onStartAdd={noop}
        onApproveHostKey={noop}
        onInstall={noop}
        onCancelAdd={noop}
        onReconnect={noop}
        onRemove={noop}
        onAddRoot={noop}
        onRemoveRoot={noop}
        onCheckGit={noop}
        {...overrides}
      />
    ),
    container
  )
  return {
    container,
    done: () => {
      dispose()
      container.remove()
    },
  }
}

async function openMethod(title: string) {
  clickButton('Add machine')
  await settle()
  const methods = document.body.querySelector('[aria-label="Ways to add a machine"]')!
  expect(methods).not.toBeNull()
  ;[...methods.querySelectorAll('button')]
    .find((button) => button.textContent?.startsWith(title))!
    .click()
  await settle()
}

test('the picker lists this computer first, then three ways in, each explained behind an info button', async () => {
  const { done } = renderPane({ onPair: noop })
  clickButton('Add machine')
  await settle()
  const here = document.body.querySelector('[aria-label="This computer"]')!
  expect(here.textContent).toContain('This computer')
  expect(here.textContent).toContain('Added')
  const methods = document.body.querySelector('[aria-label="Ways to add a machine"]')!
  expect([...methods.querySelectorAll('li')].map((row) => row.textContent)).toEqual([
    'SSHOptional quick start. Nothing to install there.',
    'Direct pairA pairing code. No account.',
    'ADEA ConnectThrough your ADEA account.',
  ])
  expect(
    [...methods.querySelectorAll('button[aria-label^="About "]')].map((button) =>
      button.getAttribute('aria-label')
    )
  ).toEqual(['About SSH', 'About Direct pair', 'About ADEA Connect'])
  // SSH only goes one way, so it asks no direction; Direct pair offers every direction.
  ;[...methods.querySelectorAll('button')].find((b) => b.textContent?.startsWith('SSH'))!.click()
  await settle()
  expect(radio('Both ways')).toBeUndefined()
  expect(document.body.querySelector('[aria-label="SSH hosts"]')).not.toBeNull()
  done()
})

test('SSH lists the config hosts with Add, and Add all skips added and removed hosts', async () => {
  const started: MachineDraft[] = []
  const all: MachineDraft[][] = []
  const hosts: SshConfigHost[] = [
    ...HOSTS,
    { alias: 'old', hostname: 'old.lan', port: 22, known: false, alreadyAdded: true },
    {
      alias: 'gone',
      hostname: 'gone.lan',
      port: 22,
      known: false,
      source: 'known-hosts',
      previouslyRemoved: true,
    },
    { alias: 'GPU', hostname: 'gpu.lan', port: 2222, known: false, source: 'known-hosts' },
  ]
  const { done } = renderPane({
    configHosts: hosts,
    onStartAdd: (draft) => started.push(draft),
    onAddAll: (drafts) => all.push([...drafts]),
  })
  await openMethod('SSH')
  const list = document.body.querySelector('[aria-label="SSH hosts"]')!
  const rows = [...list.querySelectorAll('li')].map((row) => row.textContent)
  // Tailnet machines are under Tailscale, not here.
  expect(rows).toEqual([
    'devboxdev@10.0.0.4Add',
    'oldold.lanAdded',
    'gonegone.lanRemovedAdd',
    'GPUgpu.lan:2222Add',
  ])
  clickButton('Add all (2)')
  await settle()
  expect(all).toEqual([
    [
      { name: 'devbox', host: 'devbox', nickname: 'devbox', direction: 'this-controls-it' },
      { name: 'gpu', host: 'GPU', nickname: 'GPU', direction: 'this-controls-it' },
    ],
  ])
  // A removed host can still be added on its own.
  ;[...document.body.querySelectorAll('button')]
    .find((button) => button.getAttribute('aria-label') === 'Add gone')!
    .click()
  expect(started).toEqual([
    { name: 'gone', host: 'gone', nickname: 'gone', direction: 'this-controls-it' },
  ])
  // Searching narrows the list, prefix matches first.
  const search = document.body.querySelector<HTMLInputElement>('[aria-label="Search hosts"]')!
  search.value = 'gp'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(
    [...document.body.querySelectorAll('[aria-label="SSH hosts"] li')].map((row) =>
      row.textContent?.slice(0, 3)
    )
  ).toEqual(['GPU'])
  done()
})

test('a typed host connects with its nickname and kind', async () => {
  const started: MachineDraft[] = []
  const { done } = renderPane({ onStartAdd: (draft) => started.push(draft) })
  await openMethod('SSH')
  const form = document.body.querySelector<HTMLFormElement>('form[aria-label="Type a host"]')!
  clickButton('More')
  await settle()
  form.querySelector<HTMLInputElement>('input[name="host"]')!.value = 'ops@build.lan:2200'
  form.querySelector<HTMLInputElement>('input[name="nickname"]')!.value = 'Build'
  form.querySelector<HTMLSelectElement>('select[name="kind"]')!.value = 'cloud'
  form.requestSubmit()
  await settle()
  expect(started).toEqual([
    {
      name: 'build',
      host: 'build.lan',
      user: 'ops',
      port: 2200,
      nickname: 'Build',
      kind: 'cloud',
      direction: 'this-controls-it',
    },
  ])
  done()
})

test('a typed host stays until it is added, and a port that cannot be says so', async () => {
  const started: MachineDraft[] = []
  const failed = spyOn(toast, 'error').mockImplementation(() => 1)
  const { done } = renderPane({ onStartAdd: (draft) => started.push(draft) })
  await openMethod('SSH')
  const form = document.body.querySelector<HTMLFormElement>('form[aria-label="Type a host"]')!
  const host = form.querySelector<HTMLInputElement>('input[name="host"]')!
  const type = (value: string) => {
    host.value = value
    host.dispatchEvent(new Event('input', { bubbles: true }))
    form.requestSubmit()
  }
  type('ops@build.lan:99999')
  await settle()
  expect(started).toEqual([])
  expect(failed.mock.calls.map(([title]) => title)).toEqual([
    'Check the host and the port (1 to 65535).',
  ])
  failed.mockRestore()
  // The connect may still fail: what was typed is there to try again.
  type('ops@build.lan')
  await settle()
  expect(started).toHaveLength(1)
  expect(host.value).toBe('ops@build.lan')
  done()
})

test('tailnet machines are listed by short name and added under it', async () => {
  const started: MachineDraft[] = []
  const { done } = renderPane({ onStartAdd: (draft) => started.push(draft) })
  await openMethod('SSH')
  const rows = [...document.body.querySelectorAll('[aria-label="Tailnet machines"] li')]
  expect(rows.map((row) => row.textContent)).toEqual(['nasnas.tail1234.ts.netAdd'])
  rows[0]!.querySelector('button')!.click()
  await settle()
  expect(started).toEqual([
    { name: 'nas', host: 'nas.tail1234.ts.net', nickname: 'nas', direction: 'this-controls-it' },
  ])
  done()
})

test('a pairing code pairs with the chosen direction, and paired machines list with a mark', async () => {
  const paired: unknown[] = []
  const checked: string[] = []
  const used: Array<string | undefined> = []
  const { container, done } = renderPane({
    direct: [
      {
        id: 'direct-1',
        name: 'studio',
        addresses: ['100.88.1.2:3290'],
        machineCode: 'ABCD-EFGH',
        sessionCode: 'IJKL-MNOP',
        pairedAt: '2026-11-26T00:00:00Z',
        state: 'reachable',
      },
    ],
    onPair: (...args) => paired.push(args),
    onCheckDirect: (id) => checked.push(id),
    onRemoveDirect: noop,
    onUseDirect: (id) => used.push(id),
  })
  const row = container.querySelector('[aria-label="Paired directly"] li')!
  expect(row.textContent).toContain('studio')
  expect(row.textContent).toContain('Reachable')
  expect(row.textContent).toContain('100.88.1.2:3290')
  clickButton('Check')
  expect(checked).toEqual(['direct-1'])
  clickButton('Run agents here')
  expect(used).toEqual(['direct-1'])

  await openMethod('Direct pair')
  // Every direction is open to a paired machine.
  expect(radio('Both ways')?.getAttribute('aria-disabled')).not.toBe('true')
  radio('Both ways')!.click()
  await settle()
  clickButton('Continue')
  await settle()
  const field = document.body.querySelector<HTMLInputElement>('input[name="invite"]')!
  field.value = 'adea-pair:ABCDE-FGHJK@100.70.3.4:3290'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  clickButton('Pair')
  await settle()
  expect(paired).toEqual([
    ['adea-pair:ABCDE-FGHJK@100.70.3.4:3290', '100-70-3-4', { direction: 'both', kind: 'server' }],
  ])
  done()
})

test('Adea Connect explains where to approve and shows the paired list', async () => {
  const paired = document.createElement('section')
  paired.id = 'machines-paired'
  let scrolled = false
  paired.scrollIntoView = () => {
    scrolled = true
  }
  document.body.append(paired)
  const { done } = renderPane()
  await openMethod('ADEA Connect')
  expect(document.body.textContent).toContain(
    'Sign in to ADEA on the other machine with this account, then approve it here.'
  )
  clickButton('Show paired machines')
  await settle()
  expect(scrolled).toBe(true)
  expect(document.body.querySelector('[aria-label="Ways to add a machine"]')).toBeNull()
  paired.remove()
  done()
})

test('a machine shows its nickname and kind, and Edit changes them', async () => {
  const described: unknown[] = []
  const { container, done } = renderPane({
    machines: [
      {
        name: 'devbox',
        hostname: 'devbox',
        state: 'connected',
        version: '1',
        temporary: false,
        nickname: 'Dev Box',
        kind: 'laptop',
      },
    ],
    onDescribe: (...args) => described.push(args),
  })
  const row = container.querySelector('li')!
  expect(row.textContent).toContain('Dev Box')
  expect(row.querySelector('[aria-label="Laptop"]')).not.toBeNull()
  clickButton('Edit')
  await settle()
  const form = container.querySelector<HTMLFormElement>('form[aria-label="Edit Dev Box"]')!
  form.querySelector<HTMLInputElement>('input[name="nickname"]')!.value = 'Box'
  form.querySelector<HTMLSelectElement>('select[name="kind"]')!.value = 'desktop'
  form.requestSubmit()
  await settle()
  expect(described).toEqual([[[{ name: 'devbox' }], { nickname: 'Box', kind: 'desktop' }]])
  done()
})

test('Edit renames a machine reached over SSH and paired directly on both ways in', async () => {
  const described: unknown[] = []
  const hostKey = 'a'.repeat(64)
  const { container, done } = renderPane({
    variant: 'settings',
    machines: [
      {
        name: 'devbox',
        hostname: 'devbox',
        state: 'connected',
        version: '1',
        temporary: false,
        nickname: 'devbox',
        coreId: '0123456789abcdef0123456789abcdef',
        adeaHostKeySha256: hostKey,
      },
    ],
    // Set up Adea with Direct pair gives the pairing the SSH machine's nickname.
    direct: [
      {
        id: 'direct-1',
        name: 'devbox',
        machineCode: 'AAAA-BBBB',
        state: 'reachable',
        addresses: ['192.0.2.4:3290'],
        nickname: 'devbox',
        adeaHostKeySha256: hostKey,
      } as never,
    ],
    onDescribe: (...args) => described.push(args),
  })
  // One row: this computer, then the machine both ways reach.
  expect(container.querySelectorAll('ul[aria-label="Your machines"] > li')).toHaveLength(2)
  clickButton('Edit')
  await settle()
  const form = container.querySelector<HTMLFormElement>('form[aria-label="Edit devbox"]')!
  form.querySelector<HTMLInputElement>('input[name="nickname"]')!.value = 'Studio'
  form.requestSubmit()
  await settle()
  expect(described).toEqual([
    [[{ name: 'devbox' }, { directId: 'direct-1' }], { nickname: 'Studio', kind: 'server' }],
  ])
  done()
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

const NEARBY: NearbyMachines = {
  status: 'on',
  items: [
    {
      id: 'lan:7K2M-9QXA-3HPT-W4DE',
      label: 'studio',
      machineCode: '7K2M-9QXA-3HPT-W4DE',
      hostname: 'studio-7k2m9q',
      os: 'linux',
      addresses: ['192.168.1.20:3290'],
      seenAt: '2026-12-06T00:00:00.000Z',
    },
    {
      id: 'lan:AB12-CD34-EF56-GH78',
      label: 'mini',
      machineCode: 'AB12-CD34-EF56-GH78',
      addresses: ['192.168.1.30:3290'],
      pairedId: 'direct-1',
      seenAt: '2026-12-06T00:00:00.000Z',
    },
  ],
  observedAt: '2026-12-06T00:00:00.000Z',
}

test('Direct pair lists Adea machines nearby; pairing one takes the code shown on it (adea#331)', async () => {
  const paired: unknown[] = []
  let watching = 0
  let stopped = 0
  const { done } = renderPane({
    onPair: noop,
    nearby: NEARBY,
    watchNearby: () => {
      watching += 1
      return () => {
        stopped += 1
      }
    },
    onPairNearby: (...args) => paired.push(args),
  })
  await openMethod('Direct pair')
  // Not read until the list is on screen.
  expect(watching).toBe(0)
  clickButton('Continue')
  await settle()
  expect(watching).toBe(1)
  const rows = [...document.body.querySelectorAll('[aria-label="Machines on this network"] > li')]
  expect(rows.map((row) => row.textContent)).toEqual([
    'studiostudio-7k2m9q · LinuxCode 7K2M-9QXA-3HPT-W4DEPair',
    'miniCode AB12-CD34-EF56-GH78Added',
  ])
  ;[...document.body.querySelectorAll('button')]
    .find((button) => button.getAttribute('aria-label') === 'Pair studio')!
    .click()
  await settle()
  const form = document.body.querySelector<HTMLFormElement>('form[aria-label="Pair studio"]')!
  const submit = [...form.querySelectorAll('button')].find((b) => b.textContent === 'Pair')!
  // Seeing it is not enough: no code, no pairing.
  expect(submit.disabled).toBe(true)
  const code = form.querySelector<HTMLInputElement>('input[name="code"]')!
  code.value = 'abcde-fghjk'
  code.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(submit.disabled).toBe(false)
  form.requestSubmit()
  await settle()
  expect(paired).toEqual([
    [NEARBY.items[0], 'abcde-fghjk', 'studio', { direction: 'this-controls-it', kind: 'server' }],
  ])
  // Leaving Nearby stops reading it.
  ;[...document.body.querySelectorAll('button')]
    .find((button) => button.getAttribute('aria-label') === 'Back')!
    .click()
  await settle()
  expect(stopped).toBe(1)
  done()
})

test('Nearby on a network without multicast says why, beside the pairing line', async () => {
  const { done } = renderPane({
    onPair: noop,
    nearby: {
      status: 'unavailable',
      reason: 'This network does not allow local discovery.',
      items: [],
      observedAt: '2026-12-06T00:00:00.000Z',
    },
    watchNearby: () => noop,
    onPairNearby: noop,
  })
  await openMethod('Direct pair')
  clickButton('Continue')
  await settle()
  const status = document.body.querySelector('[aria-label="Nearby machines"] [role="status"]')!
  expect(status.textContent).toBe('This network does not allow local discovery.')
  // The pairing line is right there instead.
  expect(document.body.querySelector('form[aria-label="Pair with a code"]')).not.toBeNull()
  done()
})

test('an SSH host behind a jump host says so', async () => {
  const { done } = renderPane({
    configHosts: [{ alias: 'gpu', hostname: '10.1.2.3', port: 2200, known: false, proxied: true }],
  })
  await openMethod('SSH')
  expect(document.body.querySelector('[aria-label="SSH hosts"] li')?.textContent).toBe(
    'gpu10.1.2.3:2200 via jump hostAdd'
  )
  done()
})

/** The page has settled and focus has moved where the change sent it. */
const drawn = async () => {
  await settle()
  await new Promise((resolve) => requestAnimationFrame(resolve))
}

/** Presses a control as the keyboard does: it has focus first, and focus may move once drawn. */
const press = async (control: HTMLElement) => {
  control.focus()
  control.click()
  await settle()
  await new Promise((resolve) => requestAnimationFrame(resolve))
}

test('Allow a folder and Edit take focus and give it back, and a folder’s buttons name it', async () => {
  const { container, done } = renderPane({
    variant: 'settings',
    machines: [{ name: 'devbox', hostname: '10.0.0.4', state: 'connected' } as Machine],
    roots: [{ id: 'r1', machine: 'devbox', label: 'adea', path: '/home/dev/adea' } as MachineRoot],
    onDescribe: noop,
    gitStatus: () => 'main, clean',
  })
  const named = (name: string) => container.querySelector<HTMLElement>(`[aria-label="${name}"]`)!
  const cancel = (form: string) =>
    [...container.querySelectorAll(`form[aria-label="${form}"] button`)].find(
      (entry): entry is HTMLElement => entry.textContent?.trim() === 'Cancel'
    )!
  expect(named('Git status of adea')).not.toBeNull()
  expect(named('Stop allowing adea')).not.toBeNull()
  // What Git status found replaces the folder's path on the row, so it is said too.
  expect(container.querySelector('li [role="status"]')?.textContent).toBe('main, clean')

  await press(named('Allow a folder on devbox'))
  expect(document.activeElement).toBe(named('Folder on devbox'))
  await press(cancel('Allow a folder on devbox'))
  expect(document.activeElement).toBe(named('Allow a folder on devbox'))

  const edit = () => container.querySelector<HTMLElement>('button[aria-label="Edit devbox"]')!
  expect(edit().getAttribute('aria-expanded')).toBe('false')
  await press(edit())
  expect(edit().getAttribute('aria-expanded')).toBe('true')
  await press(cancel('Edit devbox'))
  expect(document.activeElement).toBe(edit())
  done()
})

test('a folder approved before its machine was removed offers Allow again and Remove', async () => {
  const root = { id: 'r1', machine: 'devbox', label: 'adea', path: '/home/dev/adea' } as MachineRoot
  const [roots, setRoots] = createSignal<readonly MachineRoot[]>([{ ...root, needsApproval: true }])
  const allowed: string[][] = []
  const checked: string[] = []
  const { container, done } = renderPane({
    variant: 'settings',
    machines: [{ name: 'devbox', hostname: '10.0.0.4', state: 'connected' } as Machine],
    get roots() {
      return roots()
    },
    onAddRoot: (machine: string, path: string) => allowed.push([machine, path]),
    onCheckGit: (id: string) => checked.push(id),
  })
  const named = (name: string) => container.querySelector<HTMLElement>(`[aria-label="${name}"]`)
  expect(named('Git status of adea')).toBeNull()
  expect(named('Remove adea')).not.toBeNull()
  await press(named('Allow again adea')!)
  expect(allowed).toEqual([['devbox', '/home/dev/adea']])
  expect(checked).toEqual([])

  setRoots([root])
  await drawn()
  expect(document.activeElement).toBe(named('Git status of adea'))
  expect(named('Stop allowing adea')).not.toBeNull()
  done()
})

test('the name typed for a nearby machine stays while the network is read again', async () => {
  // Nearby is read every 3 seconds while it is on screen, each read with objects of its own.
  const [nearby, setNearby] = createSignal(structuredClone(NEARBY))
  const { done } = renderPane({
    onPair: noop,
    get nearby() {
      return nearby()
    },
    watchNearby: () => noop,
    onPairNearby: noop,
  })
  await openMethod('Direct pair')
  clickButton('Continue')
  await settle()
  document.body.querySelector<HTMLButtonElement>('[aria-label="Pair studio"]')!.click()
  await settle()
  const name = 'form[aria-label="Pair studio"] input[name="name"]'
  const typing = document.body.querySelector<HTMLInputElement>(name)!
  typing.focus()
  typing.value = 'my-stu'
  setNearby(structuredClone(NEARBY))
  await settle()
  expect(document.body.querySelector<HTMLInputElement>(name)!.value).toBe('my-stu')
  expect(document.activeElement === typing).toBe(true)
  done()
})

test('a host key to confirm and a password to type take the focus their request left behind', async () => {
  const [add, setAdd] = createSignal<AddStep>({ step: 'idle' })
  const [prompts, setPrompts] = createSignal<readonly AskpassPrompt[]>([])
  const { container, done } = renderPane({
    get add() {
      return add()
    },
    get prompts() {
      return prompts()
    },
    onAnswerPrompt: noop,
  })
  setAdd({
    step: 'confirm',
    draft: { name: 'devbox', host: 'devbox' },
    offers: [{ keyType: 'ssh-ed25519', fingerprint: 'SHA256:abc' }],
  } as unknown as AddStep)
  await drawn()
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Confirm host key')
  expect(
    document.getElementById(document.activeElement!.getAttribute('aria-describedby')!)?.textContent
  ).toContain('Trust one only if its fingerprint matches')

  setAdd({ step: 'idle' })
  setPrompts([
    { id: 'p1', machine: 'devbox', kind: 'password', prompt: 'dev@devbox password:' },
  ] as unknown as AskpassPrompt[])
  await drawn()
  expect(document.activeElement).toBe(container.querySelector('input[name="secret"]'))
  done()
})

const devbox = (state: Machine['state']) =>
  ({ name: 'devbox', hostname: '10.0.0.4', state }) as Machine
for (const variant of ['settings', undefined] as const) {
  test(`a new reading of the machines keeps what is typed in a row (${variant ?? 'sheet'})`, async () => {
    const [machines, setMachines] = createSignal([devbox('connected')])
    const { container, done } = renderPane({
      ...(variant ? { variant } : {}),
      get machines() {
        return machines()
      },
      roots: [
        { id: 'r1', machine: 'devbox', label: 'adea', path: '/home/dev/adea' } as MachineRoot,
      ],
      onDescribe: noop,
    })
    await press(container.querySelector<HTMLElement>('button[aria-label="Edit devbox"]')!)
    const nickname = container.querySelector<HTMLInputElement>('input[name="nickname"]')!
    nickname.focus()
    nickname.value = 'Build b'
    const folder = container.querySelector('button[aria-label="Git status of adea"]')
    setMachines([devbox('unreachable')])
    await settle()
    expect(container.textContent).toContain(variant ? 'Offline' : 'Unreachable')
    expect(container.querySelector('input[name="nickname"]')).toBe(nickname)
    expect(nickname.value).toBe('Build b')
    expect(document.activeElement).toBe(nickname)
    expect(container.querySelector('button[aria-label="Git status of adea"]')).toBe(folder)
    done()
  })
}

const question = () => ({ id: 'q1', kind: 'password', machine: 'devbox', prompt: 'Password:' })
test('reading the open questions again keeps the password being typed', async () => {
  const [prompts, setPrompts] = createSignal([question()])
  const { container, done } = renderPane({
    get prompts() {
      return prompts() as never
    },
    onAnswerPrompt: noop,
  })
  await drawn()
  const secret = container.querySelector<HTMLInputElement>('input[name="secret"]')!
  secret.focus()
  secret.value = 'hunt'
  setPrompts([question()])
  await drawn()
  expect(container.querySelector('input[name="secret"]')).toBe(secret)
  expect(secret.value).toBe('hunt')
  expect(document.activeElement).toBe(secret)
  done()
})
