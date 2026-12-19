/**
 * An Agent's standing rules in its Customize dialog (#448): rules are listed with where they came
 * from, edited, removed, and added by hand; an always-ask action cannot become a rule; and the
 * always-ask classes are named below the list.
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { AgentRulesSection } = await import('../../src/agent-rules-section')
const { alwaysAskClassOf, ruleDraftProblem, ruleProposalOf } =
  await import('../../src/octy-rules-model')
const { until } = await import('./until')

type Rule = import('../../src/octy-rules-model').OctyRule

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agent = {
  id: 'agent-octy',
  name: 'Octy',
  workspaceId: 'workspace-1',
  profile: { id: 'prf_01K8Z0CTYEAD0000000000000A', state: 'available', version: 'v' },
} as AgentSummary
type Owner = { workspaceId: string; profileId: string }
const who = (owner: Owner) => `${owner.workspaceId}/${owner.profileId}`
const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (candidate) =>
      candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label
  )
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const typeInto = (label: string, value: string) => {
  const field = [...document.querySelectorAll('label')].find(
    (candidate) => candidate.textContent?.trim() === label
  )
  const input = [...document.querySelectorAll('input')].find(
    (candidate) => field !== undefined && candidate.id === field.htmlFor
  )
  if (!input) throw new Error(`no field ${label}`)
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

const draftMr: Rule = {
  ruleId: 'rul_1',
  tool: 'gitlab',
  action: 'merge-request.create-draft',
  scope: 'project:adea',
  label: 'Open draft merge requests in adea',
  source: 'approval',
  createdAt: '2026-12-19T09:02:00.000Z',
  revision: 1,
}

function fakeService(served = true) {
  let rules: Rule[] = [draftMr]
  const calls: string[] = []
  return {
    calls,
    service: {
      available: async () => served,
      list: async (owner: Owner) => {
        calls.push(`list:${who(owner)}`)
        return rules
      },
      grant: async (
        owner: Owner,
        draft: Omit<Rule, 'ruleId' | 'source' | 'createdAt' | 'revision'>
      ) => {
        calls.push(`grant:${who(owner)}:${draft.tool}:${draft.action}:${draft.scope}`)
        const made: Rule = {
          ...draft,
          ruleId: 'rul_2',
          source: 'settings',
          createdAt: '2026-12-19T10:00:00.000Z',
          revision: 1,
        }
        rules = [...rules, made]
        return made
      },
      edit: async (
        owner: Owner,
        ruleId: string,
        change: { scope: string; label: string; expectedRevision: number }
      ) => {
        calls.push(`edit:${who(owner)}:${ruleId}:${change.scope}:${change.expectedRevision}`)
        rules = rules.map((rule) =>
          rule.ruleId === ruleId ? { ...rule, ...change, revision: rule.revision + 1 } : rule
        )
        return rules.find((rule) => rule.ruleId === ruleId)!
      },
      revoke: async (owner: Owner, ruleId: string) => {
        calls.push(`revoke:${who(owner)}:${ruleId}`)
        rules = rules.map((rule) =>
          rule.ruleId === ruleId ? { ...rule, revokedAt: '2026-12-19T11:00:00.000Z' } : rule
        )
        return rules.find((rule) => rule.ruleId === ruleId)!
      },
    },
  }
}

const mount = (service: ReturnType<typeof fakeService>['service']) => {
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(render(() => <AgentRulesSection agent={agent} service={service} />, root))
}

test('lists a rule with where it came from, and names what always asks', async () => {
  const { service } = fakeService()
  mount(service)
  await until(
    () => document.body.textContent?.includes('Open draft merge requests in adea') === true,
    'the rule'
  )
  expect(document.body.textContent).toContain('Rules · what Octy may do without asking')
  expect(document.body.textContent).toContain('GitLab · added from an approval')
  expect(document.body.textContent).toContain('Always allow')
  expect(document.body.textContent).toContain('Always asks, whatever the rules say')
  expect(document.body.textContent).toContain('Payments, sign-ins and credentials')
})

test('a host without rules shows no Rules section', async () => {
  const { service, calls } = fakeService(false)
  mount(service)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(document.body.textContent).not.toContain('Rules · what Octy may do without asking')
  expect(calls).toEqual([])
})

test('removing a rule revokes it and drops it from the list', async () => {
  const { service, calls } = fakeService()
  mount(service)
  await until(
    () => button('Remove rule: Open draft merge requests in adea') !== undefined,
    'the rule'
  )
  button('Remove rule: Open draft merge requests in adea')!.click()
  await until(
    () => !document.body.textContent?.includes('Open draft merge requests in adea'),
    'removed'
  )
  expect(calls).toContain('revoke:workspace-1/prf_01K8Z0CTYEAD0000000000000A:rul_1')
})

test('editing changes the scope at the rule’s revision', async () => {
  const { service, calls } = fakeService()
  mount(service)
  await until(
    () => button('Edit rule: Open draft merge requests in adea') !== undefined,
    'the rule'
  )
  button('Edit rule: Open draft merge requests in adea')!.click()
  await until(() => button('Save rule') !== undefined, 'the form')
  typeInto('Scope', 'project:adea/*')
  await tick()
  button('Save rule')!.click()
  await until(() => calls.some((call) => call.startsWith('edit:')), 'saved')
  expect(calls).toContain('edit:workspace-1/prf_01K8Z0CTYEAD0000000000000A:rul_1:project:adea/*:1')
})

test('Add rule refuses an always-ask action with a toast and saves a valid one', async () => {
  const { service, calls } = fakeService()
  mount(service)
  await until(() => button('Add rule') !== undefined && !button('Add rule')!.disabled, 'ready')
  button('Add rule')!.click()
  await until(() => button('Save rule') !== undefined, 'the form')
  typeInto('Tool', 'gmail')
  typeInto('Action', 'message.send')
  typeInto('Scope', 'to:anyone')
  typeInto('Describe it', 'Send email')
  await tick()
  button('Save rule')!.click()
  await until(() => recordedTitles().some((title) => title.includes('always asks')), 'refused')
  expect(calls.some((call) => call.startsWith('grant:'))).toBe(false)
  typeInto('Action', 'draft.save')
  typeInto('Scope', 'mailbox:me')
  typeInto('Describe it', 'Save email drafts')
  await tick()
  button('Save rule')!.click()
  await until(() => document.body.textContent?.includes('Save email drafts') === true, 'saved')
  expect(calls).toContain(
    'grant:workspace-1/prf_01K8Z0CTYEAD0000000000000A:gmail:draft.save:mailbox:me'
  )
})

test('the app reads always-ask actions as the Control Plane does', () => {
  expect(
    alwaysAskClassOf({ tool: 'stripe', action: 'checkout.create', scope: 'account:main' })
  ).toBe('payments')
  expect(
    alwaysAskClassOf({ tool: 'gitlab', action: 'pipeline.run', scope: 'env:production' })
  ).toBe('production')
  expect(
    alwaysAskClassOf({
      tool: 'gitlab',
      action: 'merge-request.create-draft',
      scope: 'project:adea',
    })
  ).toBeUndefined()
  expect(
    ruleDraftProblem({
      tool: 'gitlab',
      action: 'merge-request.create-draft',
      scope: 'project:adea',
      label: 'Draft MRs',
    })
  ).toBeUndefined()
  expect(
    ruleProposalOf({
      standingRule: {
        tool: 'gmail',
        action: 'message.send',
        scope: 'to:anyone',
        label: 'Send',
        short: 'sending',
      },
    })
  ).toMatchObject({ alwaysAsk: 'messages_to_others' })
  expect(ruleProposalOf({ standingRule: { tool: 'gitlab' } })).toBeUndefined()
})
