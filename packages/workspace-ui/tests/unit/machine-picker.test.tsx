import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush, Show } = await import('solid-js')
const { Toaster, toast } = await import('@adea-ai/ui/components/ui/toast')
const {
  MachineApprovalReviewButton,
  MachinePicker,
  WorkspaceMachinePicker,
  machineNickname,
  machineOptionLabel,
  machinePillReason,
  machinePillText,
  thisComputerOffer,
} = await import('../../src/machine-picker')
const {
  chooseMachine,
  chosenMachine,
  lastSeenCopy,
  publishOctyHostWriter,
  machineChoiceCopy,
  memberCanInvoke,
  needsOwnMachine,
  publishMachineSelection,
  publishThisMachineDevice,
  turnMachineName,
} = await import('../../src/machine-selection')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  toast.clear()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const now = new Date('2026-10-31T12:00:00.000Z')
const desk: RelayMachine = {
  runtimeNodeId: 'n1',
  deviceId: `rnr_${'1'.repeat(26)}`,
  name: 'Desk',
  manager: true,
  state: 'online',
  lastSeenAt: '2026-10-31T11:00:00.000Z',
}
const laptop: RelayMachine = {
  runtimeNodeId: 'n2',
  deviceId: `rnr_${'2'.repeat(26)}`,
  name: 'Laptop',
  manager: false,
  state: 'offline',
  lastSeenAt: '2026-10-31T11:55:00.000Z',
}
const old: RelayMachine = {
  ...laptop,
  deviceId: `rnr_${'3'.repeat(26)}`,
  name: 'Old PC',
  state: 'revoked',
}

test('each machine reads with its name and online, offline or removed state', () => {
  expect(machineOptionLabel(desk, now)).toBe('Desk · online')
  expect(machineOptionLabel(laptop, now)).toBe('Laptop · offline, last seen 5 min ago')
  expect(machineOptionLabel(old, now)).toBe('Old PC · removed')
  expect(lastSeenCopy(null, now)).toBe('not seen yet')
  expect(lastSeenCopy('2026-10-30T13:00:00.000Z', now)).toBe('last seen 23 h ago')
  expect(lastSeenCopy('2026-10-28T12:00:00.000Z', now)).toBe('last seen 3 days ago')
})

test('an offline chosen machine says so and offers another; nothing moves on its own', () => {
  expect(machineChoiceCopy({ machine: laptop, reason: 'chosen' })).toBe(
    'Octy on Laptop is offline. Start ADEA there, or choose another machine in Settings › Octy. Nothing moves to another machine on its own.'
  )
  expect(machineChoiceCopy({ machine: null, reason: 'off' })).toBe(
    'Octy is off. Choose a machine for it in Settings › Octy.'
  )
  expect(machineChoiceCopy({ machine: desk, reason: 'last_used' })).toBeNull()
  expect(
    machineChoiceCopy({ machine: null, reason: 'chosen_unavailable', chosenDeviceId: old.deviceId })
  ).toContain('can’t run Octy')
  expect(machineChoiceCopy({ machine: null, reason: 'no_own_machine' })).toBe(
    'Connect your computer to ask agents here.'
  )
})

test('only owners and admins hold runtime.invoke; a member must connect their own machine', () => {
  const members = [
    { userId: 'owner', role: 'owner' },
    { userId: 'admin', role: 'admin' },
    { userId: 'member', role: 'member' },
  ]
  expect(memberCanInvoke(members, 'owner')).toBe(true)
  expect(memberCanInvoke(members, 'admin')).toBe(true)
  expect(memberCanInvoke(members, 'member')).toBe(false)
  expect(memberCanInvoke(members, 'stranger')).toBeUndefined()
  publishMachineSelection('ws-own', {
    machines: [],
    choice: { machine: null, reason: 'no_own_machine' },
  })
  flush()
  expect(needsOwnMachine('ws-own')).toBe(true)
  publishMachineSelection('ws-own', {
    machines: [],
    choice: { machine: null, reason: 'no_machine' },
  })
  flush()
  expect(needsOwnMachine('ws-own')).toBe(false)
})

const openMenu = async (root: HTMLElement) => {
  root.querySelector<HTMLElement>('[aria-label^="Machine that runs Octy: "]')!.click()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

test('the machine pill names the choice in one word; its menu lists every machine', async () => {
  expect(machineNickname(desk)).toBe('Desk')
  expect(machineNickname({ ...desk, name: 'Andrew’s MacBook Pro' })).toBe('Andrew’s')
  expect(machineNickname({ ...desk, deviceId: 'local', name: 'This computer' })).toBe('Local')
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <>
        <MachinePicker
          machines={[desk, laptop, old]}
          choice={{ machine: laptop, reason: 'chosen' }}
          onChoose={() => undefined}
          now={now}
        />
        <Toaster />
      </>
    ),
    root
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  const trigger = root.querySelector('[aria-label="Machine that runs Octy: Laptop"]')
  expect(trigger?.querySelector('[data-control-label]')?.textContent).toBe('Laptop')
  expect(
    document.querySelector('li[data-opened] [data-slot="toast-title"]')?.textContent
  ).toContain('Octy on Laptop is offline')
  await openMenu(root)
  expect(document.body.textContent).toContain('Laptop · offline, last seen 5 min ago')
})

test('the conversation pill follows the workspace machine list without relying on Threads', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <WorkspaceMachinePicker workspaceId="conversation-ws" />, root)
  const none = () => root.querySelector('[aria-label="Machine that runs Octy: None"]')
  expect(none()?.getAttribute('title')).toContain('Machine selection is unavailable')

  publishMachineSelection('conversation-ws', {
    machines: [],
    choice: { machine: null, reason: 'no_machine' },
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(none()?.getAttribute('title')).toContain('No machines are available')

  publishMachineSelection('conversation-ws', {
    machines: [desk, laptop, old],
    choice: { machine: laptop, reason: 'chosen' },
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(root.querySelector('[aria-label="Machine that runs Octy: Laptop"]')).not.toBeNull()
  // The composer states the offline choice above itself; the pill stays one word.
  expect(root.textContent).not.toContain('Nothing moves to another machine on its own')
})

test('choosing another machine from the conversation moves Octy for the workspace', async () => {
  const written: Array<string | null> = []
  publishOctyHostWriter('conversation-choice', async (host) => {
    written.push(host)
    return host
  })
  publishMachineSelection('conversation-choice', {
    machines: [desk, laptop, old],
    choice: { machine: desk, reason: 'last_used' },
  })
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <WorkspaceMachinePicker workspaceId="conversation-choice" />, root)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(root.querySelector('[data-machine-picker]')).not.toBeNull()
  await openMenu(root)
  const option = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
    (item) => item.textContent?.includes('Laptop')
  )
  expect(option).toBeDefined()
  option!.click()
  await new Promise((resolve) => setTimeout(resolve, 0))
  // Adea keeps the workspace's one choice first; routing follows what it kept.
  expect(written).toEqual([laptop.deviceId])
  expect(chosenMachine('conversation-choice')).toBe(laptop.deviceId)
  publishOctyHostWriter('conversation-choice', null)
})

test('a pill with no machine says why in one word, and its menu explains and offers this computer', async () => {
  const unavailable = {
    machine: null,
    reason: 'chosen_unavailable',
    chosenDeviceId: old.deviceId,
  } as const
  expect(machinePillText(unavailable)).toBe('Unavailable')
  expect(machinePillText({ machine: null, reason: 'off' })).toBe('Off')
  expect(machinePillText({ machine: null, reason: 'no_machine' })).toBe('None')
  expect(machinePillReason(unavailable, [desk, laptop, old])).toBe(
    'The machine chosen for Octy can’t run it now. Pick another.'
  )
  // A fresh install: this computer is listed but no manager approved it yet.
  const pending = { ...desk, state: 'not_approved' } as const
  expect(machinePillReason({ machine: null, reason: 'no_machine' }, [pending], desk.deviceId)).toBe(
    'This computer isn’t approved yet. Approve it on a machine that manages this workspace.'
  )
  expect(thisComputerOffer({ machine: null, reason: 'no_machine' }, [pending], desk.deviceId)).toBe(
    undefined
  )
  // Never offered while a machine runs Octy, nor without knowing which machine this is.
  expect(
    thisComputerOffer({ machine: laptop, reason: 'chosen' }, [desk, laptop], desk.deviceId)
  ).toBe(undefined)
  expect(thisComputerOffer(unavailable, [desk, laptop])).toBeUndefined()
  expect(thisComputerOffer(unavailable, [desk, laptop], desk.deviceId)).toBe(desk)

  const written: Array<string | null> = []
  publishOctyHostWriter('use-this-computer', async (host) => {
    written.push(host)
    return host
  })
  publishThisMachineDevice('use-this-computer', desk.deviceId)
  publishMachineSelection('use-this-computer', {
    machines: [desk, laptop, old],
    choice: unavailable,
  })
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <WorkspaceMachinePicker workspaceId="use-this-computer" />, root)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(root.querySelector('[aria-label="Machine that runs Octy: Unavailable"]')).not.toBeNull()
  await openMenu(root)
  expect(document.body.textContent).toContain('The machine chosen for Octy can’t run it now.')
  const use = document.querySelector<HTMLElement>('[data-use-this-computer]')
  expect(use?.textContent).toBe('Use this computer')
  use!.click()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(written).toEqual([desk.deviceId])
  publishOctyHostWriter('use-this-computer', null)
  publishThisMachineDevice('use-this-computer', null)
})

test('a choice Adea refused changes nothing', async () => {
  const { chooseOctyHost } = await import('../../src/machine-selection')
  expect(await chooseOctyHost('no-writer', laptop.deviceId)).toBe(false)
  publishOctyHostWriter('refused', async () => {
    throw new Error('403')
  })
  expect(await chooseOctyHost('refused', laptop.deviceId)).toBe(false)
  expect(chosenMachine('refused')).toBeNull()
  publishOctyHostWriter('refused', null)
})

test('the presence read keeps the open menu and its rows, updating them in place', async () => {
  publishMachineSelection('presence-menu', {
    machines: [desk, laptop],
    choice: { machine: desk, reason: 'chosen' },
  })
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <WorkspaceMachinePicker workspaceId="presence-menu" />, root)
  await new Promise((resolve) => setTimeout(resolve, 0))
  await openMenu(root)
  const menu = document.querySelector('[role="menu"]')!
  const rows = [...menu.querySelectorAll('[role="menuitemradio"]')]
  expect(rows).toHaveLength(2)
  // The 30-second presence read: new machine objects, the laptop seen again and now online.
  publishMachineSelection('presence-menu', {
    machines: [{ ...desk }, { ...laptop, state: 'online', lastSeenAt: now.toISOString() }],
    choice: { machine: { ...desk }, reason: 'chosen' },
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(menu.isConnected).toBe(true)
  const after = [...menu.querySelectorAll('[role="menuitemradio"]')]
  expect(after.every((row, index) => row === rows[index])).toBe(true)
  expect(after[1]?.textContent).toContain('Laptop · online')
})

test('a local-only workspace reads Local on the pill', async () => {
  const local: RelayMachine = {
    ...desk,
    runtimeNodeId: 'local',
    deviceId: 'local',
    name: 'This computer',
  }
  publishMachineSelection('local-conversation', {
    machines: [local],
    choice: { machine: local, reason: 'last_used' },
  })
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <WorkspaceMachinePicker workspaceId="local-conversation" />, root)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(root.querySelector('[aria-label="Machine that runs Octy: Local"]')).not.toBeNull()
})

test('a choice is kept per workspace, and no choice means the default', () => {
  expect(chosenMachine('ws-a')).toBeNull()
  chooseMachine('ws-a', laptop.deviceId)
  expect(chosenMachine('ws-a')).toBe(laptop.deviceId)
  expect(chosenMachine('ws-b')).toBeNull()
  // Nothing is kept in this browser's storage: every device reads the workspace's one choice.
  expect(globalThis.localStorage.getItem('adea.machine-choice.ws-a')).toBeNull()
  chooseMachine('ws-a', 'off')
  expect(chosenMachine('ws-a')).toBe('off')
  chooseMachine('ws-a', null)
  expect(chosenMachine('ws-a')).toBeNull()
})

test('a turn names the machine that ran it', () => {
  expect(turnMachineName(laptop.deviceId, [desk, laptop])).toBe('Laptop')
  expect(turnMachineName(`rnr_${'9'.repeat(26)}`, [desk])).toBe('A removed machine')
  expect(turnMachineName(undefined, [desk])).toBeNull()
})

test("this computer offline says its agent host isn't responding, never to start ADEA elsewhere", () => {
  const local: RelayMachine = {
    runtimeNodeId: 'local',
    deviceId: 'local',
    name: 'This computer',
    manager: true,
    state: 'offline',
    lastSeenAt: '2026-10-31T11:58:00.000Z',
  }
  expect(machineOptionLabel(local, now)).toBe('This computer · offline, last seen 2 min ago')
  expect(machineChoiceCopy({ machine: local, reason: 'last_used' })).toBe(
    'This computer’s agent host isn’t responding. Nothing runs until it’s back.'
  )
  expect(
    machineChoiceCopy({ machine: { ...local, state: 'online' }, reason: 'last_used' })
  ).toBeNull()
})

test('waiting machine approvals open their review', () => {
  const root = document.createElement('div')
  document.body.append(root)
  const [review, setReview] = createSignal(true)
  let opened = 0
  dispose = render(
    () => (
      <Show when={review()}>
        <MachineApprovalReviewButton
          review={{
            count: 2,
            open: () => {
              opened++
            },
          }}
        />
      </Show>
    ),
    root
  )
  const button = [...root.querySelectorAll('button')].find((entry) =>
    entry.textContent?.includes('2 pending machine approvals')
  )
  expect(button).toBeDefined()
  button?.click()
  expect(opened).toBe(1)
  setReview(false)
  flush()
  expect(root.textContent).not.toContain('pending machine approvals')
})
