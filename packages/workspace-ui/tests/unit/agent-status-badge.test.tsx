// The Agent status badge renders exact labels, tones and accessible structure, and reuses
// canonical status objects so unchanged refreshes do not touch the DOM or drop focus.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { AgentStatusBadge } = await import('../../src/agent-status')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const baseAgent: AgentSummary = {
  createdAt: '2026-08-30T00:00:00.000Z',
  id: 'agent-1',
  lifecycleState: 'active',
  name: 'Planner',
  presentationMetadata: {},
  profile: { id: 'general', state: 'available', version: '1' },
  updatedAt: '2026-08-30T00:00:00.000Z',
  workspaceId: 'workspace-1',
}

const clone = (agent: AgentSummary): AgentSummary => ({
  ...agent,
  profile: { ...agent.profile },
  ...(agent.external ? { external: { ...agent.external } } : {}),
})

function mount(element: () => unknown) {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => element() as never, root)
  flush()
  disposers.push(() => {
    dispose()
    root.remove()
  })
  return root
}

function chip(root: Element) {
  return root.querySelector<HTMLElement>('[data-slot="status-chip"]')!
}

test('badges keep exact labels, tones and accessible chip structure', () => {
  const root = mount(() => (
    <div>
      <ul>
        <li data-case="configured">
          <AgentStatusBadge agent={baseAgent} />
        </li>
        <li data-case="short">
          <AgentStatusBadge agent={baseAgent} short />
        </li>
        <li data-case="blocked">
          <AgentStatusBadge
            agent={baseAgent}
            short
            blocked="No model can run on this machine yet."
          />
        </li>
        <li data-case="missing">
          <AgentStatusBadge
            agent={{ ...baseAgent, profile: { ...baseAgent.profile, state: 'missing' } }}
          />
        </li>
        <li data-case="unavailable">
          <AgentStatusBadge
            agent={{ ...baseAgent, profile: { ...baseAgent.profile, state: 'unavailable' } }}
          />
        </li>
        <li data-case="archived">
          <AgentStatusBadge agent={{ ...baseAgent, lifecycleState: 'archived' }} />
        </li>
        <li data-case="draft">
          <AgentStatusBadge agent={{ ...baseAgent, lifecycleState: 'draft' }} />
        </li>
        <li data-case="external-ready">
          <AgentStatusBadge
            agent={{
              ...baseAgent,
              external: {
                provider: 'grok_bot',
                state: 'ready',
                webhookSet: true,
                sharedContext: true,
              },
            }}
          />
        </li>
        <li data-case="external-pending">
          <AgentStatusBadge
            agent={{
              ...baseAgent,
              external: {
                provider: 'openai_dot',
                state: 'pending',
                webhookSet: true,
                sharedContext: true,
              },
            }}
          />
        </li>
        <li data-case="external-unlinked">
          <AgentStatusBadge
            agent={{
              ...baseAgent,
              external: {
                provider: 'grok_bot',
                state: 'revoked',
                webhookSet: true,
                sharedContext: true,
              },
            }}
          />
        </li>
      </ul>
    </div>
  ))
  const expectations: Record<string, { text: string; dot: string }> = {
    configured: { text: 'Configured', dot: 'bg-success' },
    short: { text: 'Ready', dot: 'bg-success' },
    blocked: { text: 'Needs setup', dot: 'bg-warning' },
    missing: { text: 'Needs configuration', dot: 'bg-warning' },
    unavailable: { text: 'Profile unavailable', dot: 'bg-transparent' },
    archived: { text: 'Archived', dot: 'bg-muted-foreground' },
    draft: { text: 'Draft', dot: 'bg-muted-foreground' },
    'external-ready': { text: 'Connected', dot: 'bg-success' },
    'external-pending': { text: 'Waiting', dot: 'bg-warning' },
    'external-unlinked': { text: 'Unlinked', dot: 'bg-muted-foreground' },
  }
  for (const [name, expected] of Object.entries(expectations)) {
    const row = root.querySelector(`[data-case="${name}"]`)!
    const status = chip(row)
    expect(status.textContent).toBe(expected.text)
    expect(status.parentElement?.getAttribute('class')).toContain('inline-flex max-w-full')
    const dot = status.querySelector('[aria-hidden="true"]')!
    expect(dot.getAttribute('class')).toContain(expected.dot)
    expect(dot.getAttribute('class')).toContain('size-2')
    const label = status.querySelectorAll(':scope > span')[1]!
    expect(label.textContent).toBe(expected.text)
  }
  expect(root.querySelector('button, input, textarea, select')).toBeNull()
})

test('unchanged refreshes keep badge DOM and focus, and status/short/blocked updates reach it', () => {
  const [agent, setAgent] = createSignal(baseAgent)
  const [short, setShort] = createSignal(false)
  const [blocked, setBlocked] = createSignal<string | undefined>(undefined)
  const root = mount(() => <AgentStatusBadge agent={agent()} short={short()} blocked={blocked()} />)
  const status = chip(root)
  const dot = status.querySelector('[aria-hidden="true"]')!
  const guard = document.createElement('div')
  guard.tabIndex = 0
  root.append(guard)
  guard.focus()
  const mutations: MutationRecord[] = []
  const observer = new MutationObserver((records) => mutations.push(...records))
  observer.observe(root, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  })

  // A fresh equal Agent object leaves every status binding untouched.
  setAgent(clone(baseAgent))
  flush()
  expect(observer.takeRecords()).toHaveLength(0)
  expect(document.activeElement).toBe(guard)
  expect(status.textContent).toBe('Configured')
  expect(dot.getAttribute('class')).toContain('bg-success')

  // A changed profile updates the badge in place, without replacing the chip or moving focus.
  setAgent({ ...clone(baseAgent), profile: { ...baseAgent.profile, state: 'unavailable' } })
  flush()
  expect(chip(root)).toBe(status)
  expect(status.textContent).toBe('Profile unavailable')
  expect(dot.getAttribute('class')).toContain('bg-transparent')
  expect(document.activeElement).toBe(guard)

  setShort(true)
  flush()
  expect(status.textContent).toBe('Profile unavailable')

  setAgent(clone(baseAgent))
  flush()
  expect(status.textContent).toBe('Ready')
  setBlocked('No provider key on this machine.')
  flush()
  expect(status.textContent).toBe('Needs setup')
  expect(dot.getAttribute('class')).toContain('bg-warning')
  setBlocked(undefined)
  setShort(false)
  flush()
  expect(status.textContent).toBe('Configured')
  expect(dot.getAttribute('class')).toContain('bg-success')
  expect(observer.takeRecords().length).toBeGreaterThan(0)
  expect(document.activeElement).toBe(guard)
  observer.disconnect()
})
