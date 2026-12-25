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
const { alwaysAskClassOf, ruleButtonWords, ruleDraftProblem, ruleProposalOf } =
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

const words = (short: string, scope: string) => ruleButtonWords({ short, scope })

test('the Always allow words say the scope the rule grants', () => {
  expect(words('draft MRs in adea', 'project:adea')).toBe('draft MRs in adea')
  expect(words('draft MRs in adea', '*')).toBe('draft MRs in adea (anywhere)')
  expect(words('draft MRs in adea', 'project:*')).toBe('draft MRs in adea (any project)')
  expect(words('draft MRs in adea', 'project:ad*')).toBe(
    'draft MRs in adea (any project starting with ad)'
  )
  expect(words('draft MRs in adea', 'project:other')).toBe('draft MRs in adea (project:other)')
  // A word that only happens to match the place does not name it.
  expect(words('read files in web', 'folder:in')).toBe('read files in web (folder:in)')
  expect(words('draft MRs in adea and docs', 'project:docs')).toBe(
    'draft MRs in adea and docs (project:docs)'
  )
  expect(words('type into a terminal here', 'machine:m1')).toBe(
    'typing into any terminal on this machine'
  )
  expect(words('type into a terminal here', 'machine:*')).toBe(
    'typing into a terminal here (any machine)'
  )
})

test('a rule that was removed says so even when the list cannot be read after it', async () => {
  const { service } = fakeService()
  let offline = false
  const list = service.list
  service.list = async (owner) => {
    if (offline) throw new Error('offline')
    return list(owner)
  }
  mount(service)
  const remove = 'Remove rule: Open draft merge requests in adea'
  await until(() => button(remove)?.disabled === false, 'the rule')
  offline = true
  button(remove)!.click()
  await until(() => button(remove) === undefined, 'the rule to go')
  expect(recordedTitles()).toEqual([])
})

test('an added rule closes the form even when the list cannot be read after it', async () => {
  const { service, calls } = fakeService()
  let offline = false
  const list = service.list
  service.list = async (owner) => {
    if (offline) throw new Error('offline')
    return list(owner)
  }
  mount(service)
  await until(() => button('Add rule')?.disabled === false, 'ready')
  button('Add rule')!.click()
  await until(() => button('Save rule') !== undefined, 'the form')
  typeInto('Tool', 'gmail')
  typeInto('Action', 'draft.save')
  typeInto('Scope', 'mailbox:me')
  typeInto('Describe it', 'Save email drafts')
  await tick()
  offline = true
  button('Save rule')!.click()
  await until(() => document.body.textContent?.includes('Save email drafts') === true, 'saved')
  // Still open, it would add the same rule again.
  expect(button('Save rule')).toBeUndefined()
  expect(recordedTitles()).toEqual([])
  expect(calls.filter((call) => call.startsWith('grant:'))).toHaveLength(1)
})

test('rules that could not be loaded can be asked for again', async () => {
  const { service } = fakeService()
  let offline = true
  const list = service.list
  service.list = async (owner) => {
    if (offline) throw new Error('offline')
    return list(owner)
  }
  mount(service)
  await until(
    () => recordedTitles().includes('Rules could not be loaded. Try again.'),
    'the failure'
  )
  await until(() => button('Try again')?.disabled === false, 'a way to try again')
  offline = false
  button('Try again')!.click()
  await until(
    () => document.body.textContent?.includes('Open draft merge requests in adea') === true,
    'the rule'
  )
})

test('Enter in a rule’s field saves the rule, not the form around it', async () => {
  const { service, calls } = fakeService()
  mount(service)
  await until(() => button('Add rule') !== undefined && !button('Add rule')!.disabled, 'ready')
  button('Add rule')!.click()
  await until(() => button('Save rule') !== undefined, 'the form')
  typeInto('Tool', 'gmail')
  typeInto('Action', 'draft.save')
  typeInto('Scope', 'mailbox:me')
  typeInto('Describe it', 'Save email drafts')
  await tick()
  const field = document.querySelector<HTMLInputElement>('input[placeholder="project:adea"]')!
  const press = (init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      ...init,
    })
    field.dispatchEvent(event)
    return event
  }
  // Choosing a composed word is not a save.
  press({ isComposing: true })
  await tick()
  expect(calls.some((call) => call.startsWith('grant:'))).toBe(false)
  // Unprevented, the browser submits the Customize form this section sits in and closes it.
  expect(press().defaultPrevented).toBe(true)
  await until(() => document.body.textContent?.includes('Save email drafts') === true, 'saved')
  expect(calls.filter((call) => call.startsWith('grant:'))).toHaveLength(1)
})

/** Opens the rule's editor, then changes it elsewhere, as a second window does. */
async function editedElsewhere(change: (rule: Rule) => Rule) {
  const { service, calls } = fakeService()
  let rule = draftMr
  mount({
    ...service,
    list: async () => [rule],
    edit: async (_owner, _ruleId, next) => {
      calls.push(`edit:${next.scope}:${next.expectedRevision}`)
      if (rule.revokedAt || next.expectedRevision !== rule.revision) throw new Error('conflict')
      rule = { ...rule, ...next, revision: rule.revision + 1 }
      return rule
    },
  })
  const edit = 'Edit rule: Open draft merge requests in adea'
  await until(() => button(edit)?.disabled === false, 'the rule')
  button(edit)!.click()
  await until(() => button('Save rule') !== undefined, 'the form')
  rule = change(rule)
  typeInto('Scope', 'project:adea/*')
  await tick()
  button('Save rule')!.click()
  await until(() => recordedTitles().length > 0, 'the refusal')
  return calls
}

test('a rule changed elsewhere shows as it is now, and the next save goes through', async () => {
  const calls = await editedElsewhere((rule) => ({
    ...rule,
    label: 'Open merge requests',
    revision: 2,
  }))
  expect(recordedTitles()).toEqual(['This rule changed. Check the newer one, then save again.'])
  expect(document.body.textContent).toContain('Open merge requests')
  await until(() => button('Save rule')?.disabled === false, 'Save again')
  button('Save rule')!.click()
  await until(() => button('Save rule') === undefined, 'saved')
  expect(calls).toEqual(['edit:project:adea/*:1', 'edit:project:adea/*:2'])
})

test('a rule removed elsewhere leaves the list and its editor', async () => {
  await editedElsewhere((rule) => ({ ...rule, revokedAt: '2026-12-19T11:00:00.000Z' }))
  expect(recordedTitles()).toEqual(['This rule was removed.'])
  await until(() => button('Save rule') === undefined, 'the form closed')
  expect(button('Edit rule: Open draft merge requests in adea')).toBeUndefined()
})

test('what is typed while a rule is being saved is kept', async () => {
  const { service, calls } = fakeService()
  let answer!: () => void
  const held = new Promise<void>((resolve) => (answer = resolve))
  mount({
    ...service,
    grant: async (owner, draft) => {
      await held
      return service.grant(owner, draft)
    },
  })
  await until(() => button('Add rule')?.disabled === false, 'the rules')
  button('Add rule')!.click()
  await until(() => button('Save rule') !== undefined, 'the form')
  for (const [label, value] of [
    ['Tool', 'gitlab'],
    ['Action', 'issue.create'],
    ['Scope', 'project:adea'],
    ['Describe it', 'Open issues'],
  ] as const) {
    typeInto(label, value)
    await tick()
  }
  button('Save rule')!.click()
  await until(() => button('Save rule')?.disabled === true, 'saving')
  typeInto('Describe it', 'Open issues in adea')
  answer()
  await until(() => calls.some((call) => call.startsWith('grant:')), 'granted')
  await until(() => button('Save rule')?.disabled !== true, 'saved')
  // The rule exists now, so what was typed since changes it instead of adding a second one.
  expect(document.body.querySelector('[aria-label="Edit rule"]')).not.toBeNull()
  button('Save rule')!.click()
  await until(() => button('Save rule') === undefined, 'saved again')
  expect(calls.filter((call) => /^(grant|edit):/.test(call))).toEqual([
    `grant:${who({ workspaceId: 'workspace-1', profileId: agent.profile.id })}:gitlab:issue.create:project:adea`,
    `edit:${who({ workspaceId: 'workspace-1', profileId: agent.profile.id })}:rul_2:project:adea:1`,
  ])
  expect(document.body.textContent).toContain('Open issues in adea')
})
