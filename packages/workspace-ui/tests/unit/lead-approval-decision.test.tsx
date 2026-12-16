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

test('the owner approves or denies; the decision names the approval and its effect', async () => {
  const decided: string[] = []
  mount({
    approvals: [{ approvalId: 'int_1', prompt, effectDigest }],
    canDecide: true,
    onDecide: async (approval, decision) => {
      decided.push(`${decision}:${approval.approvalId}:${approval.effectDigest}`)
    },
  })
  expect(document.body.textContent).toContain(prompt)
  button(`Approve: ${prompt}`)!.click()
  await settle()
  button(`Deny: ${prompt}`)!.click()
  await settle()
  expect(decided).toEqual([`approve:int_1:${effectDigest}`, `deny:int_1:${effectDigest}`])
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
  button(`Approve: ${prompt}`)!.click()
  await settle()
  const refusal = recordedToasts.find((entry) => entry.tone === 'error')
  expect(refusal?.title).toContain("The machine didn't accept this browser's decision.")
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(button(`Approve: ${prompt}`)!.disabled).toBe(false)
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
