// Requests about this machine keep one id for as long as the same machine, or Octy, asks: one that
// ran out of time comes back under the id it had. These guard that it is shown again, and that an
// answered one is not.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createRoot, createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { MachineApprovalPrompt } = await import('../../src/approval-requests')
const { useRelayApprovals } = await import('../../src/relay-approvals')
type RelayApprovalRequest = import('../../src/platform').RelayApprovalRequest

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const dialog = () => document.querySelector('[aria-label="Control request"]')
const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

const octy = {
  id: 'control:octy:w1',
  kind: 'control',
  name: 'Octy',
  code: 'OCTY-CODE',
  access: 'commands',
} as const

test('a request that ran out of time opens the prompt again when it is asked again', async () => {
  const [items, setItems] = createSignal<Parameters<typeof MachineApprovalPrompt>[0]['requests']>([
    octy,
  ])
  const denied: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MachineApprovalPrompt
        requests={items()}
        onApprove={async () => undefined}
        onDeny={async (id) => denied.push(id)}
      />
    ),
    root
  )
  await settle()
  expect(dialog()).not.toBeNull()

  // Nobody answered: the question is withdrawn, and the dialog goes with it.
  setItems([])
  await settle()
  expect(dialog()).toBeNull()

  setItems([{ ...octy, code: 'NEXT-CODE' }])
  await settle()
  expect(dialog()?.textContent).toContain('NEXT-CODE')
  button('Deny Octy')!.click()
  await settle()
  expect(denied).toEqual(['control:octy:w1'])

  // Closed by the person while it still waits, it stays closed until something new is asked.
  button('Close')!.click()
  await settle()
  setItems([{ ...octy, code: 'NEXT-CODE' }])
  await settle()
  expect(dialog()).toBeNull()
})

test('a read that began before an answer does not bring the answered request back', async () => {
  const request: RelayApprovalRequest = {
    requestId: 'r1',
    memberName: 'Dana',
    isSelf: false,
    access: 'content',
    label: 'Safari on macOS',
    sessionFingerprint: 'AAAA-BBBB',
    deviceFingerprint: 'CCCC-DDDD',
    requestedAt: '2026-10-31T00:00:00.000Z',
  }
  const reads: Array<(requests: readonly RelayApprovalRequest[]) => void> = []
  const service = {
    list: () => new Promise<readonly RelayApprovalRequest[]>((resolve) => reads.push(resolve)),
    answer: async () => undefined,
  }
  await createRoot(async (disposeRoot) => {
    const relay = useRelayApprovals(service)
    await settle()
    reads[0]!([request])
    await settle()
    expect(relay.approvals()).toEqual([request])

    // A poll is still on its way when the person answers; its list is from before the answer.
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(reads).toHaveLength(2)
    const answered = relay.approve('r1')
    await settle()
    expect(relay.approvals()).toEqual([])
    expect(reads).toHaveLength(3)
    reads[2]!([])
    await answered
    reads[1]!([request])
    await settle()
    expect(relay.approvals()).toEqual([])
    disposeRoot()
  })
})
