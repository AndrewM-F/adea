// A turn goes on reporting while an approval waits. These guard the person's decision against that:
// the card they are pressing or tabbing through stays the same card, and a decision whose answer
// was lost is not called refused.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { LeadApprovalDecision, leadApprovalErrorMessage, pendingLeadApprovals } =
  await import('../../src/lead-approval-decision')
const { nameApprovalEvents } = await import('../../src/approval-machine-name')
type RuntimeEvent = import('@adea-ai/types/dev-runtime').RuntimeEvent

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const event = (kind: string, payload: Record<string, unknown>) =>
  ({ kind, payload }) as unknown as RuntimeEvent
/** A machine change, which the chat shows with the machine's name put into its prompt. */
const requested = (requestId: string, text: string) =>
  event('approval.requested', {
    requestId,
    prompt: `Type into a terminal on a machine: ${text}`,
    effectDigest: `sha256:${'e'.repeat(64)}`,
    eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
    standingRule: {
      tool: 'octy-machines',
      action: 'terminal.input',
      scope: 'machine:m1',
      label: 'Type into a terminal on this machine',
      short: 'type into a terminal here',
    },
  })
const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!

for (const [name, names, where] of [
  ['with its machine named', new Map([['m1', 'Studio']]), 'Studio'],
  ['with no known machine name', new Map(), 'a machine'],
] as const)
  test(`a waiting approval ${name} keeps its card and focus while the turn reports on`, async () => {
    const [events, setEvents] = createSignal<readonly RuntimeEvent[]>([requested('int_1', 'ls')])
    const decided: string[] = []
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(
      () => (
        <LeadApprovalDecision
          approvals={pendingLeadApprovals(nameApprovalEvents(events(), names))}
          canDecide
          onDecide={async (approval, decision) =>
            decided.push(`${decision}:${approval.approvalId}`)
          }
        />
      ),
      root
    )
    const deny = button(`Deny: Type into a terminal on ${where}: ls`)
    deny.focus()
    setEvents((held) => [...held, event('turn.assistant_delta', {}), requested('int_2', 'pwd')])
    await settle()
    expect(button(`Deny: Type into a terminal on ${where}: pwd`)).not.toBeNull()
    expect(deny.isConnected).toBe(true)
    expect(document.activeElement === deny).toBe(true)
    deny.click()
    await settle()
    expect(decided).toEqual(['deny:int_1'])
  })

const resolved = (requestId: string) => event('approval.resolved', { requestId })

test('the keyboard keeps its place while a decision is on its way and when its card goes', async () => {
  const [events, setEvents] = createSignal<readonly RuntimeEvent[]>([
    requested('int_1', 'ls'),
    requested('int_2', 'pwd'),
  ])
  const { promise, resolve: answered } = Promise.withResolvers<void>()
  const transcript = document.createElement('div')
  transcript.tabIndex = 0
  const root = document.createElement('div')
  transcript.append(root)
  document.body.append(transcript)
  dispose = render(
    () => (
      <LeadApprovalDecision
        approvals={pendingLeadApprovals(events())}
        canDecide
        onDecide={() => promise}
      />
    ),
    root
  )
  const allow = button('Allow once: Type into a terminal on a machine: ls')
  allow.focus()
  allow.click()
  await settle()
  // A disabled button would drop the focus it holds.
  expect(allow.disabled).toBe(false)
  expect(allow.getAttribute('aria-disabled')).toBe('true')
  answered()
  setEvents((held) => [...held, resolved('int_1')])
  await settle()
  expect(document.activeElement?.getAttribute('aria-label')).toBe(
    'Allow once: Type into a terminal on a machine: pwd'
  )
  setEvents((held) => [...held, resolved('int_2')])
  await settle()
  expect(document.activeElement === transcript).toBe(true)
})

test('a decision whose answer was lost is not reported as nothing approved', () => {
  for (const lost of [
    new Error('relay dropped'),
    { code: 'LEAD_APPROVAL_ANSWER_RESPONSE_INVALID' },
  ]) {
    expect(leadApprovalErrorMessage(lost)).toContain('may already count')
    expect(leadApprovalErrorMessage(lost)).not.toMatch(/nothing was approved/i)
  }
})
