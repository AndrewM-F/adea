import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { LeadApprovalDecision, leadApprovalErrorMessage, pendingLeadApprovals } =
  await import('../../src/lead-approval-decision')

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
const effectDigest = `sha256:${'e'.repeat(64)}`
const prompt = 'Approve the pending governed effect so the lead can continue.'
const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

/** One click as the browser counts it: 2 is the second of a double click, 0 a key press. */
const press = (name: string, detail: number) =>
  button(name)!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))

let seq = 0
const event = (kind: string, payload: Record<string, unknown>) =>
  ({
    schemaVersion: 1,
    eventId: `pte:${++seq}`,
    runtimeSessionId: 'pi-lead:dispatch_1',
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-10-31T00:00:00.000Z',
    receivedAt: '2026-10-31T00:00:00.000Z',
    source: 'host',
    sourceEventId: `source:${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    payload,
  }) as never
const requested = (requestId: string, answerable = true) =>
  event('approval.requested', {
    schemaVersion: 1,
    requestId,
    prompt,
    ...(answerable
      ? {
          eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
          effectDigest,
        }
      : { eligibility: { eligible: false, reason: 'response_unavailable' } }),
  })

const mount = (props: Parameters<typeof LeadApprovalDecision>[0]) => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <LeadApprovalDecision {...props} />, root)
}

test('only answerable approvals no decision has settled are pending', () => {
  const events = [
    requested('int_1'),
    requested('int_2', false),
    requested('int_3'),
    event('approval.resolved', {
      schemaVersion: 1,
      requestId: 'int_3',
      requestEventId: 'pte:3',
      decision: 'approved',
    }),
    requested('int_4'),
    event('approval.expired', {
      schemaVersion: 1,
      requestId: 'int_4',
      requestEventId: 'pte:5',
      decision: 'expired',
    }),
  ]
  expect(pendingLeadApprovals(events)).toEqual([{ approvalId: 'int_1', prompt, effectDigest }])
})

test('an answer given here is told, for Needs you to ask no longer', async () => {
  const { leadDecisions } = await import('../../src/lead-decisions')
  let refused = true
  mount({
    approvals: pendingLeadApprovals([requested('int_told')]),
    canDecide: true,
    onDecide: async () => {
      if (refused) throw new Error('offline')
    },
  })
  const before = leadDecisions()
  button(`Allow once: ${prompt}`)!.click()
  await settle()
  expect(leadDecisions()).toBe(before)
  refused = false
  button(`Allow once: ${prompt}`)!.click()
  await settle()
  expect(leadDecisions()).toBe(before + 1)
})

test('the owner approves or denies; the decision names the approval and its effect', async () => {
  const decided: string[] = []
  mount({
    approvals: [
      { approvalId: 'int_1', prompt, effectDigest },
      { approvalId: 'int_2', prompt: 'Another', effectDigest },
    ],
    canDecide: true,
    onDecide: async (approval, decision) => {
      decided.push(`${decision}:${approval.approvalId}:${approval.effectDigest}`)
    },
  })
  expect(document.body.textContent).toContain(prompt)
  button(`Allow once: ${prompt}`)!.click()
  await settle()
  button('Deny: Another')!.click()
  await settle()
  expect(decided).toEqual([`approve:int_1:${effectDigest}`, `deny:int_2:${effectDigest}`])
})

test('a member sees the request read-only', () => {
  mount({
    approvals: [{ approvalId: 'int_1', prompt, effectDigest }],
    canDecide: false,
    onDecide: async () => {
      throw new Error('a member never decides')
    },
  })
  expect(document.body.textContent).toContain(prompt)
  expect(document.body.textContent).toContain('Waiting for the workspace owner to approve or deny.')
  expect(document.querySelectorAll('button')).toHaveLength(0)
})

test('a refusal keeps the request and a toast says nothing was approved', async () => {
  mount({
    approvals: [{ approvalId: 'int_1', prompt, effectDigest }],
    canDecide: true,
    onDecide: async () => {
      throw Object.assign(new Error('refused'), { code: 'RELAY_APPROVAL_FORBIDDEN' })
    },
  })
  button(`Allow once: ${prompt}`)!.click()
  await settle()
  const refusal = recordedToasts.find((entry) => entry.tone === 'error')
  expect(refusal?.title).toContain("The machine didn't accept this browser's decision.")
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(button(`Allow once: ${prompt}`)!.disabled).toBe(false)
})

test('every refusal says what happened, and none says it was approved', () => {
  for (const code of [
    'MACHINE_NOT_CONNECTED',
    'RELAY_APPROVAL_UNVERIFIABLE',
    'PI_APPROVAL_NOT_AUTHORITATIVE',
    'PI_APPROVAL_DECISION_REPLAYED',
    'PI_APPROVAL_EFFECT_MISMATCH',
    'PI_LEAD_DEADLINE_EXPIRED',
    'SOMETHING_ELSE',
  ]) {
    const message = leadApprovalErrorMessage({ code })
    expect(message.length).toBeGreaterThan(0)
    expect(message.replace(/nothing was approved/i, '')).not.toContain('approved')
  }
})

const proposal = {
  tool: 'gitlab',
  action: 'merge-request.create-draft',
  scope: 'project:adea',
  label: 'Open draft merge requests in adea',
  short: 'draft MRs in adea',
}

test('a request carries Octy’s recommendation and the rule Always allow would make', () => {
  const events = [
    event('approval.requested', {
      schemaVersion: 1,
      requestId: 'int_9',
      prompt,
      eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
      effectDigest,
      recommendation: { decision: 'allow', reason: 'It only writes a new branch; nothing merges.' },
      standingRule: proposal,
    }),
  ]
  expect(pendingLeadApprovals(events)).toEqual([
    {
      approvalId: 'int_9',
      prompt,
      effectDigest,
      recommendation: 'Recommended: allow. It only writes a new branch; nothing merges.',
      proposal,
    },
  ])
})

test('Always allow saves the rule first, then allows this one action', async () => {
  const calls: string[] = []
  mount({
    approvals: [{ approvalId: 'int_1', prompt, effectDigest, proposal }],
    canDecide: true,
    onDecide: async (approval, decision) => {
      calls.push(`${decision}:${approval.approvalId}`)
    },
    onAlwaysAllow: async (approval, rule) => {
      calls.push(`rule:${approval.approvalId}:${rule.scope}`)
    },
  })
  expect(document.body.textContent).toContain('Always allow draft MRs in adea')
  button(`Always allow draft MRs in adea: ${prompt}`)!.click()
  await settle()
  expect(calls).toEqual(['rule:int_1:project:adea', 'approve:int_1'])
})

test('a rule that cannot be saved approves nothing', async () => {
  const calls: string[] = []
  mount({
    approvals: [{ approvalId: 'int_1', prompt, effectDigest, proposal }],
    canDecide: true,
    onDecide: async (_approval, decision) => {
      calls.push(decision)
    },
    onAlwaysAllow: async () => {
      throw new Error('STANDING_RULE_ALWAYS_ASK')
    },
  })
  button(`Always allow draft MRs in adea: ${prompt}`)!.click()
  await settle()
  expect(calls).toEqual([])
  expect(recordedToasts.find((entry) => entry.tone === 'error')?.title).toContain(
    'Nothing was approved'
  )
})

test('an action that always asks offers Allow once and Deny only', () => {
  mount({
    approvals: [
      {
        approvalId: 'int_1',
        prompt,
        effectDigest,
        proposal: { ...proposal, action: 'invoice.pay', alwaysAsk: 'payments' },
      },
    ],
    canDecide: true,
    onDecide: async () => undefined,
    onAlwaysAllow: async () => undefined,
  })
  expect(button(`Allow once: ${prompt}`)).not.toBeNull()
  expect(button(`Deny: ${prompt}`)).not.toBeNull()
  expect(document.body.textContent).not.toContain('Always allow')
})

test('a decision the machine took closes its card before the turn is read again', async () => {
  const decided: string[] = []
  mount({
    approvals: [{ approvalId: 'int_1', prompt, effectDigest }],
    canDecide: true,
    onDecide: async (approval, decision) => {
      decided.push(`${decision}:${approval.approvalId}`)
    },
  })
  button(`Allow once: ${prompt}`)!.click()
  await settle()
  expect(button(`Deny: ${prompt}`)).toBeNull()
  expect(decided).toEqual(['approve:int_1'])
})

test('a double click on Allow once does not allow the next request', async () => {
  const decided: string[] = []
  mount({
    approvals: [
      { approvalId: 'int_1', prompt: 'First', effectDigest },
      { approvalId: 'int_2', prompt: 'Second', effectDigest },
    ],
    canDecide: true,
    onDecide: async (approval) => {
      decided.push(approval.approvalId)
    },
  })
  press('Allow once: First', 1)
  await settle()
  press('Allow once: Second', 2)
  await settle()
  expect(decided).toEqual(['int_1'])
  press('Allow once: Second', 0)
  await settle()
  expect(decided).toEqual(['int_1', 'int_2'])
})

test('a re-read of the same request leaves its card, and focus in it, in place', async () => {
  const { createSignal } = await import('solid-js')
  const read = (): Parameters<typeof LeadApprovalDecision>[0]['approvals'] => [
    { approvalId: 'int_1', prompt, effectDigest },
  ]
  const [approvals, setApprovals] = createSignal(read())
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <LeadApprovalDecision approvals={approvals()} canDecide onDecide={async () => undefined} />
    ),
    root
  )
  const deny = button(`Deny: ${prompt}`)!
  deny.focus()
  // The turn is read again every few seconds: the same request in new objects, then another one.
  setApprovals([...read(), { approvalId: 'int_2', prompt: 'Another action.', effectDigest }])
  await settle()
  expect(button('Deny: Another action.')).not.toBeNull()
  expect(button(`Deny: ${prompt}`)).toBe(deny)
  expect(document.activeElement).toBe(deny)
})

test('Always allow stays with the turn it was pressed in when the person moves on meanwhile', async () => {
  const { createSignal } = await import('solid-js')
  const [turn, setTurn] = createSignal({ dispatchId: 'dispatch_1', approvalId: 'int_1' })
  const decided: string[] = []
  let saved!: () => void
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => {
    const onDecide = () => {
      const { dispatchId } = turn()
      return async (approval: { approvalId: string }, decision: string) => {
        decided.push(`${decision}:${dispatchId}:${approval.approvalId}`)
      }
    }
    return (
      <LeadApprovalDecision
        approvals={[
          { approvalId: turn().approvalId, prompt: turn().approvalId, effectDigest, proposal },
        ]}
        canDecide
        onDecide={onDecide()}
        onAlwaysAllow={() => new Promise<void>((resolve) => (saved = resolve))}
      />
    )
  }, root)
  button('Always allow draft MRs in adea: int_1')!.click()
  await settle()
  // Another conversation, whose own request the first one's slow machine does not hold up.
  setTurn({ dispatchId: 'dispatch_2', approvalId: 'int_2' })
  await settle()
  expect(button('Deny: int_2')!.disabled).toBe(false)
  button('Deny: int_2')!.click()
  await settle()
  saved()
  await settle()
  expect(decided).toEqual(['deny:dispatch_2:int_2', 'approve:dispatch_1:int_1'])
})

test('a rule saved before its approval fails is said, and is not saved twice', async () => {
  const calls: string[] = []
  mount({
    approvals: [{ approvalId: 'int_1', prompt, effectDigest, proposal }],
    canDecide: true,
    onDecide: async (_approval, decision) => {
      calls.push(decision)
      if (calls.length === 2)
        throw Object.assign(new Error('refused'), { code: 'RELAY_APPROVAL_UNVERIFIABLE' })
    },
    onAlwaysAllow: async () => {
      calls.push('rule')
    },
  })
  button(`Always allow draft MRs in adea: ${prompt}`)!.click()
  await settle()
  // The rule stands from here on, whatever the person decides about this one action.
  expect(recordedToasts.find((entry) => entry.tone === 'error')?.title).toBe(
    `${leadApprovalErrorMessage({ code: 'RELAY_APPROVAL_UNVERIFIABLE' })} The rule was saved.`
  )
  button(`Always allow draft MRs in adea: ${prompt}`)!.click()
  await settle()
  expect(calls).toEqual(['rule', 'approve', 'approve'])
})

test('a decision whose answer was lost never reads as one that did nothing', () => {
  for (const code of [
    'RELAY_UNAVAILABLE',
    'RELAY_RESULT_INVALID',
    'RELAY_LEAD_RESPONSE_INVALID',
    'LEAD_APPROVAL_ANSWER_RESPONSE_INVALID',
  ])
    expect(leadApprovalErrorMessage({ code })).not.toContain('Nothing was approved')
  // A machine that was offline never got it.
  expect(leadApprovalErrorMessage({ code: 'RELAY_DEVICE_OFFLINE' })).toContain(
    'Nothing was approved'
  )
})
