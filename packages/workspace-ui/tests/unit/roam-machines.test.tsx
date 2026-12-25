// The Roam machine and run-detail views over a fake connection: a host key is never trusted without
// the person, a failed move changes nothing, and run details are read only once opened.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { locationText, machineErrorCopy, parseSshAddress, sshAddressText } =
  await import('../../src/roam/machines-model')
const { RoamMachinesSettings } = await import('../../src/roam/machines-settings')
const { RoamLocationPill } = await import('../../src/roam/location-pill')
const { diagnosticsSummary, durationText, RoamRunDetails } =
  await import('../../src/roam/diagnostics-panel')

const { MachineSettings } = await import('../../src/machine-settings')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const DEVICE = {
  machine: 'd',
  name: 'This device',
  kind: 'device',
  access: 'use',
  agentsWork: true,
  status: 'ready',
  inherited: true,
  canEdit: false,
}
const DESK = { ...DEVICE, machine: 's', name: 'Desk', kind: 'ssh', inherited: false, canEdit: true }

type Answer = (input: never) => unknown
function connection(calls: Record<string, Answer>, events: Record<string, unknown>) {
  const sent: Array<readonly [string, unknown]> = []
  const watched: string[] = []
  let push: ((event: unknown) => void) | undefined
  const roam = {
    async call(op: string, input: never) {
      sent.push([op, input])
      return calls[op]?.(input)
    },
    watch(op: string, _input: unknown, { onEvent }: { onEvent(event: unknown): void }) {
      watched.push(op)
      push = onEvent
      if (op in events) onEvent(events[op])
      return () => {}
    },
  }
  return { roam: roam as never, sent, watched, push: (event: unknown) => push?.(event) }
}
const settle = async () => {
  for (let turn = 0; turn < 5; turn++) {
    flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
async function mount(view: () => unknown) {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(view as never, host))
  await settle()
}
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (one) => (one.getAttribute('aria-label') ?? one.textContent)?.trim() === name
  )!
const press = async (name: string) => {
  button(name).click()
  await settle()
}
const type = async (index: number, text: string) => {
  const input = document.querySelectorAll('input')[index]!
  input.value = text
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
}

describe('SSH address', () => {
  test('reads what ssh takes and writes it back', () => {
    for (const text of ['me@desk.local', 'desk', 'me@10.0.0.4:2222', 'me@[fe80::1]:2200']) {
      expect(sshAddressText(parseSshAddress(text)!)).toBe(text)
    }
  })
  test('refuses an option, a space and a bad port', () => {
    for (const text of ['', '-oProxyCommand=x', 'a b', 'desk:0', 'desk:70000', '-l@desk']) {
      expect(parseSshAddress(text)).toBeUndefined()
    }
  })
})

test('a removed machine is named as removed, not replaced', () => {
  const location = { kind: 'machine', machine: 's', folder: '/a', name: null } as const
  expect(locationText({ ...location, state: 'missing' })).toBe('Removed machine')
  expect(locationText({ kind: 'none' })).toBe('No machine')
})

test('a changed host key asks for a check, not a retry', () => {
  expect(machineErrorCopy(new RoamError('unavailable', 'host_key'))).toContain('Check the new key')
})

describe('machines settings', () => {
  test('only an SSH machine set here can be edited or removed', async () => {
    const { roam } = connection({}, { 'machines.watch': [DEVICE, DESK] })
    await mount(() => <RoamMachinesSettings roam={roam} />)
    expect(document.body.textContent).toContain('This device')
    expect(button('Edit Desk')).toBeDefined()
    expect(button('Edit This device')).toBeUndefined()
  })

  test('a removed machine leaves the keyboard in the list', async () => {
    const { roam, push } = connection({}, { 'machines.watch': [DEVICE, DESK] })
    await mount(() => <RoamMachinesSettings roam={roam} />)
    button('Edit Desk').focus()
    push([DEVICE])
    await settle()
    expect(button('Edit Desk')).toBeUndefined()
    expect(document.activeElement).not.toBe(document.body)
  })

  test('adds a machine only after its key was shown and trusted', async () => {
    const { roam, sent } = connection(
      {
        'machines.sshHostKeys': () => [
          { key: 'ssh-ed25519 AAAA', type: 'ssh-ed25519', fingerprint: 'SHA256:shown' },
        ],
        'machines.sshAdd': () => ({ machine: 'n' }),
      },
      { 'machines.watch': [DEVICE] }
    )
    await mount(() => <RoamMachinesSettings roam={roam} />)
    await press('Add SSH machine')
    await type(0, 'me@desk.local')
    await press('Check host key')
    expect(document.body.textContent).toContain('SHA256:shown')
    expect(sent.map(([op]) => op)).toEqual(['machines.sshHostKeys'])
    await press('Trust and add')
    expect(sent[1]).toEqual([
      'machines.sshAdd',
      {
        name: 'desk.local',
        address: { host: 'desk.local', user: 'me' },
        hostKeys: ['ssh-ed25519 AAAA'],
      },
    ])
  })
})

test('a move that fails says so and keeps the folder dialog open', async () => {
  const { roam, sent } = connection(
    {
      'machines.select': () => {
        throw new RoamError('invalid', 'folder')
      },
    },
    {
      'machines.watch': [DEVICE, DESK],
      'machines.watchLocation': {
        kind: 'machine',
        machine: 'd',
        folder: '/work',
        name: 'This device',
        state: 'ready',
      },
    }
  )
  await mount(() => <RoamLocationPill roam={roam} session="x" />)
  const pill = button('Machine this chat works on: This device')
  pill.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  pill.click()
  await settle()
  const desk = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.includes('Desk')
  )!
  desk.click()
  await settle()
  await type(0, '/nope')
  await press('Work here')
  expect(sent.filter(([op]) => op !== 'sessions.folders')).toEqual([
    ['machines.select', { session: 'x', location: { machine: 's', folder: '/nope' }, retry: true }],
  ])
  expect(document.body.textContent).toContain('Nothing was changed.')
})

const refused = (reason: string) =>
  machineErrorCopy(Object.assign(new Error('x'), { code: 'unsupported', reason }))
test('says what to do when this computer cannot use SSH', () => {
  expect(refused('windows')).toBe('SSH machines aren’t available on Windows yet.')
  expect(refused('ssh')).toBe('This computer has no SSH client. Install OpenSSH, then try again.')
})

const page = (roam?: never) => () => (
  <MachineSettings
    section="machines"
    local={{ load: async () => ({}), save: async () => {} } as never}
    localExecutionMode={null}
    onSelectSection={() => {}}
    {...(roam ? { roam } : {})}
  />
)
const shown = () => document.body.textContent?.includes('Machines agents work on')

describe('Settings › Machines', () => {
  test('shows the machines agents work on while Roam is on', async () => {
    const { roam } = connection({}, { 'machines.watch': [DEVICE] })
    await mount(page(roam))
    for (let round = 0; round < 50 && !shown(); round++) await settle()
    expect(shown()).toBe(true)
  })
  test('shows nothing of Roam while it is off', async () => {
    await mount(page())
    for (let round = 0; round < 10; round++) await settle()
    expect(document.body.textContent).toContain('Your machines')
    expect(shown()).toBe(false)
  })
})

describe('run details', () => {
  const usage = { input: 100, output: 20, cacheRead: 300, cacheWrite: 0, estimatedUsd: 0.1 }
  const details = {
    session: 'x',
    conversation: '1',
    state: 'idle',
    totals: [{ model: 'a/b', ...usage }],
    spans: [
      {
        kind: 'tool',
        span: 'x:1:2',
        entry: 2,
        startedAt: 1,
        durationMs: 14,
        tool: 'bash',
        failed: true,
      },
    ],
    before: null,
  } as const

  test('lists each step without its content', async () => {
    const { roam, watched } = connection({}, { 'diagnostics.watch': details })
    await mount(() => <RoamRunDetails roam={roam} session="x" />)
    expect(watched).toEqual(['diagnostics.watch'])
    expect(document.querySelector('[data-roam-span="tool"]')?.textContent).toBe(
      'bashFailed14\u00a0ms'
    )
  })
  test('counts every token once', () => {
    expect(diagnosticsSummary(details)).toBe('400 tokens in (75% cached), 20 out')
    expect(durationText(61_000)).toBe('1\u00a0min\u00a01\u00a0s')
    expect(durationText(119_700)).toBe('2\u00a0min\u00a00\u00a0s')
    expect(durationText(59_990)).toBe('1\u00a0min\u00a00\u00a0s')
  })
})
