import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { toast } from '@adea-ai/ui/components/ui/toast'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ApiClientError } = await import('@adea-ai/api-client')
const { MachineActionsButton, MachineRow, MachinesState } =
  await import('../src/components/remote/remote-machines-view')
const { remoteClient } = await import('../src/lib/remote-client')

type Machine = Parameters<typeof MachineRow>[0]['machine']

const machine = (overrides: Partial<Machine> = {}): Machine => ({
  id: 'rn_1',
  name: 'Studio VPS',
  platform: 'Linux',
  softwareVersion: '0.145.1',
  state: 'offline',
  lastSeenAt: null,
  workspaceId: 'wsp_1',
  workspaceName: 'Personal',
  ...overrides,
})

let dispose: (() => void) | undefined
const restores: (() => void)[] = []
// Failures are toasts; the spy records their titles instead of mounting a toaster.
const toastTitles: string[] = []
const showToast = spyOn(toast, 'show').mockImplementation((options) => {
  toastTitles.push(options.title)
  return toastTitles.length
})
const dismissToast = spyOn(toast, 'dismiss').mockImplementation(() => undefined)

afterEach(() => {
  dispose?.()
  dispose = undefined
  for (const restore of restores.splice(0)) restore()
  document.body.innerHTML = ''
  toastTitles.length = 0
})

afterAll(async () => {
  showToast.mockRestore()
  dismissToast.mockRestore()
  await GlobalRegistrator.unregister()
})

async function waitFor<T>(read: () => T | null | undefined, message: string): Promise<T> {
  const deadline = Date.now() + 3000
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function button(name: string): HTMLButtonElement | null {
  return (
    [...document.querySelectorAll('button')].find(
      (element) =>
        element.getAttribute('aria-label') === name || element.textContent?.trim() === name
    ) ?? null
  )
}

function mount(props: Parameters<typeof MachineActionsButton>[0]) {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <MachineActionsButton {...props} />, host)
}

test('renames a machine and refreshes what lists it', async () => {
  const calls: unknown[][] = []
  const rename = spyOn(remoteClient(), 'renameRuntimeNode').mockImplementation(async (...args) => {
    calls.push(args)
  })
  restores.push(() => rename.mockRestore())
  let changed = 0
  mount({ machine: machine(), onChanged: () => (changed += 1) })

  button('Actions for Studio VPS')!.click()
  ;(await waitFor(() => button('Rename'), 'no Rename')).click()
  const input = await waitFor(
    () => document.querySelector<HTMLInputElement>('input[aria-label="Name"]'),
    'no name field'
  )
  input.value = '  Build server  '
  input.dispatchEvent(new Event('input', { bubbles: true }))
  // Solid applies the typed name on its next flush, as it does between a keystroke and a tap.
  await new Promise((resolve) => setTimeout(resolve, 0))
  button('Save')!.click()

  await waitFor(() => changed === 1, 'list not refreshed')
  expect(calls).toEqual([['wsp_1', 'rn_1', 'Build server']])
  expect(document.querySelector('input[aria-label="Name"]')).toBeNull()
})

test('revokes only after the confirmation, and says why a refusal failed', async () => {
  const calls: unknown[][] = []
  let refuse = true
  const revoke = spyOn(remoteClient(), 'revokeRuntimeNode').mockImplementation(async (...args) => {
    calls.push(args)
    if (refuse) throw new ApiClientError('forbidden', 403, 'unauthorized')
  })
  restores.push(() => revoke.mockRestore())
  let changed = 0
  mount({ machine: machine(), onChanged: () => (changed += 1) })

  button('Actions for Studio VPS')!.click()
  ;(await waitFor(() => button('Revoke'), 'no Revoke')).click()
  await waitFor(() => document.body.textContent?.includes('Revoke Studio VPS?'), 'no confirmation')
  expect(calls).toEqual([])

  button('Revoke')!.click()
  const refusal = await waitFor(() => toastTitles.at(-1), 'no refusal shown')
  expect(refusal).toBe("You can't change machines in this workspace.")
  expect(changed).toBe(0)

  refuse = false
  button('Revoke')!.click()
  await waitFor(() => changed === 1, 'list not refreshed')
  expect(calls).toEqual([
    ['wsp_1', 'rn_1', 'Revoked from Octy > Machines'],
    ['wsp_1', 'rn_1', 'Revoked from Octy > Machines'],
  ])
})

test('a revoked machine says so and offers no actions', () => {
  const revoked = machine({ state: 'revoked' })
  mount({ machine: revoked, onChanged: () => {} })
  expect(button('Actions for Studio VPS')).toBeNull()
  dispose?.()
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <MachineRow machine={revoked} />, host)
  expect(document.body.textContent).toContain('Revoked')
})

test('an account without machines is told how to add one on any computer, not only a Mac', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const machines = { latest: [], loading: false, error: undefined } as unknown as Parameters<
    typeof MachinesState
  >[0]['machines']
  dispose = render(
    () => (
      <MachinesState machines={machines} refetch={() => {}}>
        {() => null}
      </MachinesState>
    ),
    host
  )
  expect(document.body.textContent).toContain('Sign in to ADEA on your computer with this account.')
})
