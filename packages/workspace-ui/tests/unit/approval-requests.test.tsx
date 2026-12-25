import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedToasts, recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { render } = await import('@solidjs/web')
type JSX = import('@solidjs/web').JSX.Element
type ApprovalRequest = import('../../src/approval-requests').ApprovalRequest
const {
  ApprovalPending,
  ApprovalRequests,
  MachineApprovalPrompt,
  SpendAlertBanner,
  machineRequestWaitingCopy,
  relayApprovalRequest,
  spendAlertMessage,
} = await import('../../src/approval-requests')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * Catches the action of the latest toast of `tone` shown while `run` runs, since the shared
 * recorder keeps only the words; `showAction` renders it as the toast would. The toast method
 * is put back afterwards.
 */
async function withToastActions(
  tone: 'info' | 'warning',
  run: (showAction: () => HTMLElement) => Promise<void> | void
) {
  const recorded = toast[tone]
  let latest: (() => JSX) | undefined
  const disposers: Array<() => void> = []
  toast[tone] = (title, options) => {
    latest = options?.action
    return recorded(title, options)
  }
  const showAction = () => {
    const host = document.createElement('div')
    document.body.append(host)
    if (latest) disposers.push(render(latest, host))
    return host
  }
  try {
    await run(showAction)
  } finally {
    toast[tone] = recorded
    for (const disposeAction of disposers) disposeAction()
  }
}

const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

/** One click as the browser counts it: 2 is the second of a double click, 0 a key press. */
const press = (name: string, detail: number) =>
  button(name)!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))

const requests = [
  { id: 'r1', kind: 'session', name: 'Pixel 9', code: 'ABCD-EFGH' },
  {
    id: 'r2',
    kind: 'member',
    name: 'Dana',
    code: 'WXYZ-0123',
    conversation: 'Launch group',
    access: 'content',
  },
] as const

const mount = (props: Parameters<typeof ApprovalRequests>[0]) => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <ApprovalRequests {...props} />, root)
}

test('each request names who asks, shows the code to compare, and decides once', async () => {
  const decided: string[] = []
  mount({
    requests,
    onApprove: async (id) => decided.push(`approve:${id}`),
    onDeny: async (id) => decided.push(`deny:${id}`),
  })
  const text = document.body.textContent ?? ''
  expect(text).toContain('Pixel 9 wants to use Octy on this computer.')
  expect(text).toContain('Dana wants to read Launch group.')
  expect(text).toContain('ABCD-EFGH')
  expect(text).toContain('WXYZ-0123')
  expect(text).toContain('Read history only.')

  button('Approve Dana')!.click()
  await settle()
  button('Deny Pixel 9')!.click()
  await settle()
  expect(decided).toEqual(['approve:r2', 'deny:r1'])
})

test('the keyboard keeps its place while a decision is on its way and when its row goes', async () => {
  const { createSignal } = await import('solid-js')
  const [waiting, setWaiting] = createSignal<readonly ApprovalRequest[]>(requests)
  const { promise, resolve: answered } = Promise.withResolvers<void>()
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <ApprovalRequests
        requests={waiting()}
        onApprove={() => promise}
        onDeny={async () => undefined}
      />
    ),
    root
  )
  const approve = button('Approve Pixel 9')!
  approve.focus()
  approve.click()
  await settle()
  // A disabled button would drop the focus it holds.
  expect(approve.disabled).toBe(false)
  expect(approve.getAttribute('aria-disabled')).toBe('true')
  answered()
  setWaiting(requests.slice(1))
  await settle()
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Approve Dana')
})

test('a failed decision keeps the row and says so in a toast', async () => {
  mount({
    requests: [requests[0]],
    onApprove: async () => {
      throw new Error('offline')
    },
    onDeny: async () => undefined,
  })
  button('Approve Pixel 9')!.click()
  await settle()
  expect(recordedToasts).toContainEqual({ tone: 'error', title: 'That did not work. Try again.' })
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(button('Approve Pixel 9')).not.toBeNull()
})

test('no requests renders nothing', () => {
  mount({ requests: [], onApprove: async () => undefined, onDeny: async () => undefined })
  expect(document.querySelector('[aria-label="Requests"]')).toBeNull()
})

test("a relay request reads as another of the person's machines, their own session, or a member", () => {
  const base = {
    requestId: 'q1',
    kind: 'session',
    memberName: 'Dana',
    access: 'content',
    label: 'Safari on macOS',
    sessionFingerprint: 'SESS-1234',
    deviceFingerprint: 'DEV-5678',
    requestedAt: '2026-10-31T09:00:00.000Z',
  } as const
  const row = { id: 'q1', code: 'SESS-1234', access: 'content' }
  expect(
    relayApprovalRequest({ ...base, kind: 'device', isSelf: true, label: 'Studio Mac' })
  ).toEqual({
    ...row,
    kind: 'machine',
    name: 'Studio Mac',
  })
  expect(relayApprovalRequest({ ...base, isSelf: true })).toEqual({
    ...row,
    kind: 'session',
    name: 'Safari on macOS',
  })
  expect(relayApprovalRequest({ ...base, isSelf: false })).toEqual({
    ...row,
    kind: 'member',
    name: 'Dana',
  })
})

test("a member's computer is named as theirs, and works only for them", () => {
  const machine = relayApprovalRequest({
    workspaceId: 'workspace-1',
    requestId: 'q2',
    kind: 'device',
    memberName: 'Dana',
    isSelf: false,
    access: 'own',
    label: 'Dana laptop',
    sessionFingerprint: 'MACH-1234',
    deviceFingerprint: 'DEV-5678',
    requestedAt: '2026-10-31T09:00:00.000Z',
  })
  mount({
    requests: [machine, { id: 'q3', kind: 'member', name: 'Dana', code: 'SESS-1', access: 'own' }],
    onApprove: async () => undefined,
    onDeny: async () => undefined,
  })
  const text = document.body.textContent ?? ''
  expect(text).toContain("Dana's machine, Dana laptop, wants to join this computer's keyring.")
  expect(text).not.toContain('Another of your machines')
  expect(text).toContain('Runs work only for them.')
  expect(text).toContain('Runs work only on their own computers.')
})

test('a device or session the keyring lists asks before it first controls this computer', () => {
  const base = {
    workspaceId: 'workspace-1',
    requestId: 'control:spk_1',
    kind: 'control' as const,
    memberName: 'Dana',
    isSelf: false,
    access: 'commands' as const,
    label: 'Studio Mac',
    sessionFingerprint: 'CTRL-0001',
    deviceFingerprint: 'MAIN-0001',
    requestedAt: '2026-12-02T10:00:00.000Z',
  }
  expect(relayApprovalRequest({ ...base, isSelf: true })).toMatchObject({
    kind: 'control',
    name: 'Studio Mac',
  })
  const row = relayApprovalRequest(base)
  expect(row).toMatchObject({ kind: 'control', name: "Dana's Studio Mac", code: 'CTRL-0001' })
  mount({ requests: [row], onApprove: async () => undefined, onDeny: async () => undefined })
  const text = document.body.textContent ?? ''
  expect(text).toContain("Dana's Studio Mac wants to control this computer.")
  expect(text).toContain('Full access: it can run work on this computer.')
  expect(text).toContain('CTRL-0001')
})

test("another of the person's machines asks to join the keyring", () => {
  mount({
    requests: [{ id: 'm1', kind: 'machine', name: 'Studio Mac', code: 'MACH-0001' }],
    onApprove: async () => undefined,
    onDeny: async () => undefined,
  })
  expect(document.body.textContent).toContain(
    "Another of your machines, Studio Mac, wants to join this computer's keyring."
  )
})

test('a browser waiting on approval says history opens once one of the owner’s devices approves, and leads to Settings', async () => {
  let reviewed = 0
  const root = document.createElement('div')
  document.body.append(root)
  await withToastActions('info', async (showAction) => {
    dispose = render(
      () => <ApprovalPending state="pending" onReview={() => (reviewed += 1)} />,
      root
    )
    await settle()
    expect(recordedToasts).toContainEqual({
      tone: 'info',
      title: "History opens here once one of the owner's machines approves this browser.",
    })
    expect(root.textContent).toBe('')
    showAction().querySelector<HTMLButtonElement>('button')?.click()
    expect(reviewed).toBe(1)
    dispose()
    dispose = render(
      () => <ApprovalPending state="confirm_primary" onReview={() => undefined} />,
      root
    )
    await settle()
    expect(recordedTitles()).toContain('Approved. Confirm the code in Settings.')
    expect(showAction().textContent).toContain('Compare codes')
  })
})

const spend = {
  at: '2026-11-01T04:00:00.000Z',
  spentMicrounits: 10_500_000,
  heldMicrounits: 5_000_000,
  capMicrounits: 25_000_000,
  alertMicrounits: 10_000_000,
}

test('the spend alert names what was spent apart from what is only set aside, and the limit', () => {
  expect(spendAlertMessage(spend)).toBe(
    'Pi has spent $10.50 on this computer. Another $5.00 is set aside for turns still running or not yet settled. New turns stop when spending and set-aside amounts reach the $25.00 limit.'
  )
  expect(spendAlertMessage({ ...spend, heldMicrounits: 0 })).toBe(
    'Pi has spent $10.50 on this computer. New turns stop at the $25.00 limit.'
  )
})

test('the spend alert is a toast that can be dismissed', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  let dismissed = 0
  await withToastActions('warning', async (showAction) => {
    dispose = render(
      () => <SpendAlertBanner notice={spend} onDismiss={() => (dismissed += 1)} />,
      root
    )
    await settle()
    expect(recordedToasts).toContainEqual({ tone: 'warning', title: spendAlertMessage(spend) })
    expect(root.textContent).toBe('')
    Array.from(showAction().querySelectorAll('button'))
      .find((candidate) => candidate.textContent === 'Dismiss')!
      .click()
    expect(dismissed).toBe(1)
  })
})

test('a new machine request opens a prompt with the comparison code and explicit decision', async () => {
  const { createSignal } = await import('solid-js')
  const [items, setItems] = createSignal<Parameters<typeof ApprovalRequests>[0]['requests']>([])
  const decided: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MachineApprovalPrompt
        requests={items()}
        onApprove={async (id) => {
          decided.push(id)
          setItems([])
        }}
        onDeny={async () => {}}
      />
    ),
    root
  )
  await settle()
  setItems([requests[0]])
  await settle()
  expect(document.body.textContent).not.toContain('ABCD-EFGH')
  setItems([{ id: 'device-1', kind: 'machine', name: 'Studio Mac', code: 'ABCD-EFGH' }])
  await settle()
  expect(document.body.textContent).toContain('ABCD-EFGH')
  expect(document.body.textContent).toContain('Approve only if their screen shows')
  button('Close')!.click()
  await settle()
  expect(document.querySelector('[aria-label="Machine access request"]')).toBeNull()
  setItems([{ id: 'device-1', kind: 'machine', name: 'Studio Mac', code: 'ABCD-EFGH' }])
  await settle()
  expect(document.querySelector('[aria-label="Machine access request"]')).toBeNull()
  setItems([
    { id: 'device-1', kind: 'machine', name: 'Studio Mac', code: 'ABCD-EFGH' },
    { id: 'device-2', kind: 'machine', name: 'Laptop', code: 'JKLM-NOPQ' },
  ])
  await settle()
  expect(document.querySelector('[aria-label="Machine access request"]')).not.toBeNull()
  button('Approve Studio Mac')!.click()
  await settle()
  expect(decided).toEqual(['device-1'])
})

test('an already waiting machine request opens the prompt on mount', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MachineApprovalPrompt
        requests={[{ id: 'waiting', kind: 'machine', name: 'Laptop', code: 'JKLM-NOPQ' }]}
        onApprove={async () => {}}
        onDeny={async () => {}}
      />
    ),
    root
  )
  await settle()
  expect(document.querySelector('[aria-label="Machine access request"]')).not.toBeNull()
  expect(document.body.textContent).toContain('JKLM-NOPQ')
})

test('Octy asking to control this computer opens the prompt, and a toast reopens it while it waits', async () => {
  const octy = {
    id: 'control:octy:w1',
    kind: 'control',
    name: 'Octy',
    code: 'OCTY-CODE',
    access: 'commands',
  } as const
  expect(machineRequestWaitingCopy([octy])).toBe(
    'Octy is waiting for your OK to control this computer.'
  )
  expect(machineRequestWaitingCopy([requests[0]])).toBeNull()
  await withToastActions('warning', async (showAction) => {
    const { createSignal } = await import('solid-js')
    const [items, setItems] = createSignal<Parameters<typeof ApprovalRequests>[0]['requests']>([
      octy,
    ])
    const decided: string[] = []
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(
      () => (
        <MachineApprovalPrompt
          requests={items()}
          onApprove={async (id) => {
            decided.push(id)
            setItems([])
          }}
          onDeny={async () => {}}
        />
      ),
      root
    )
    await settle()
    // The dialog is up at once: nothing to find in a closed sidebar.
    expect(document.querySelector('[aria-label="Control request"]')).not.toBeNull()
    expect(document.body.textContent).toContain('Octy wants to control this computer.')
    expect(document.body.textContent).toContain('OCTY-CODE')
    expect(recordedTitles()).not.toContain('Octy is waiting for your OK to control this computer.')
    // Closed while it still waits: a standing toast says so, and its Review reopens the dialog.
    button('Close')!.click()
    await settle()
    expect(document.querySelector('[aria-label="Control request"]')).toBeNull()
    expect(recordedTitles()).toContain('Octy is waiting for your OK to control this computer.')
    const review = [...showAction().querySelectorAll('button')].find(
      (candidate) => candidate.textContent === 'Review'
    )
    review!.click()
    await settle()
    expect(document.querySelector('[aria-label="Control request"]')).not.toBeNull()
    button('Approve Octy')!.click()
    await settle()
    expect(decided).toEqual(['control:octy:w1'])
  })
})

test('a new request leaves the rows already shown in place; a changed one redraws its own text', async () => {
  const { createSignal } = await import('solid-js')
  const [list, setList] = createSignal<Parameters<typeof ApprovalRequests>[0]['requests']>(
    requests.map((request) => ({ ...request }))
  )
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <ApprovalRequests
        requests={list()}
        onApprove={async () => undefined}
        onDeny={async () => undefined}
      />
    ),
    root
  )
  const pixel = button('Approve Pixel 9')!.closest('li')
  const dana = button('Approve Dana')!.closest('li')
  setList([
    { ...requests[0] },
    { ...requests[1], code: 'NEW1-CODE' },
    { id: 'r3', kind: 'session', name: 'Laptop', code: 'QQQQ-1111' },
  ])
  await settle()
  expect(button('Approve Pixel 9')!.closest('li')).toBe(pixel)
  expect(button('Approve Dana')!.closest('li')).toBe(dana)
  expect(dana?.textContent).toContain('NEW1-CODE')
  expect(button('Approve Laptop')).not.toBeNull()
})

test('a double click on Approve does not approve the next request', async () => {
  const { createSignal } = await import('solid-js')
  const [list, setList] = createSignal<Parameters<typeof ApprovalRequests>[0]['requests']>(requests)
  const decided: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <ApprovalRequests
        requests={list()}
        onApprove={async (id) => {
          decided.push(id)
          setList((current) => current.filter((entry) => entry.id !== id))
        }}
        onDeny={async () => undefined}
      />
    ),
    root
  )
  press('Approve Pixel 9', 1)
  await settle()
  // Dana's row has moved up under the pointer by the second click.
  press('Approve Dana', 2)
  await settle()
  expect(decided).toEqual(['r1'])
  press('Approve Dana', 0)
  await settle()
  expect(decided).toEqual(['r1', 'r2'])
})

test('a machine that asks again after its request was answered opens the prompt again', async () => {
  const { createSignal } = await import('solid-js')
  // Octy's control request keeps one id per workspace, however often it asks.
  const octy = {
    id: 'control:octy:w1',
    kind: 'control',
    name: 'Octy',
    code: 'OCTY-CODE',
    access: 'commands',
  } as const
  const [items, setItems] = createSignal<Parameters<typeof ApprovalRequests>[0]['requests']>([octy])
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MachineApprovalPrompt
        requests={items()}
        onApprove={async () => {}}
        onDeny={async () => void setItems([])}
      />
    ),
    root
  )
  await settle()
  button('Deny Octy')!.click()
  await settle()
  expect(document.querySelector('[aria-label="Control request"]')).toBeNull()
  setItems([octy])
  await settle()
  expect(document.querySelector('[aria-label="Control request"]')).not.toBeNull()
})

test('a request that arrives while the panel is open is read out, one already there is not', async () => {
  const { createSignal, flush } = await import('solid-js')
  const [waiting, setWaiting] = createSignal<readonly ApprovalRequest[]>([
    { id: 'r1', kind: 'session', name: 'Pixel 9', code: 'ABCD-EFGH' },
  ])
  const root = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <ApprovalRequests
        requests={waiting()}
        onApprove={async () => undefined}
        onDeny={async () => undefined}
      />
    ),
    root
  )
  flush()
  const status = () => root.querySelector('[role="status"]')!.textContent
  expect(status()).toBe('')
  setWaiting((before) => [
    ...before,
    { id: 'r2', kind: 'session', name: 'Work laptop', code: 'IJKL-MNOP' },
  ])
  await settle()
  expect(status()).toBe('Work laptop wants to use Octy on this computer.')
  setWaiting([])
  await settle()
  expect(status()).toBe('')
})
