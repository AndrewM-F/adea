import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { foldSearchText } from '@adea-ai/ui/lib/text'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')
const { agentLabels } = await import('../../src/agent-code')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const departments = [
  'Research',
  'Release',
  'Runtime',
  'Review',
  'Build',
  'Deploy',
  'Support',
  'Design',
  'Data',
  'Docs',
  'Finance',
  'Legal',
]
const baseAgents = [
  { id: '1a2b-x', name: 'Rhea' },
  { id: '9f8e-y', name: 'Rhea' },
  { id: 'zoe', name: 'Zoé Laurent' },
  ...Array.from(
    { length: 320 },
    (_, index) =>
      ({
        id: `agent-${index}`,
        name: `${index % 11 === 0 ? 'Zoé' : departments[index % departments.length]} Agent ${String(index).padStart(4, '0')}`,
      }) as AgentSummary
  ),
] as AgentSummary[]

const options = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('[role="option"]')]

function mount(initialAgents: readonly AgentSummary[]) {
  const root = document.createElement('div')
  document.body.append(root)
  const [agents, setAgents] = createSignal(initialAgents)
  const [draft, setDraft] = createSignal('')
  dispose = render(
    () => (
      <MessageComposer
        agents={agents()}
        artifacts={[]}
        channelId="channel-mentions"
        draft={draft()}
        onDraftChange={setDraft}
        onSubmit={async () => undefined}
      />
    ),
    root
  )
  const field = root.querySelector('textarea')!
  const type = (text: string) => {
    field.value = text
    field.setSelectionRange(text.length, text.length)
    field.dispatchEvent(new InputEvent('input', { bubbles: true }))
    flush()
  }
  return { field, root, type, draft, setAgents }
}

test('rapid @ queries over a large catalog keep exact order and disambiguated labels', async () => {
  const view = mount(baseAgents)
  view.type('@re')
  await until(() => options(view.root).length > 0, 'the mention list')
  const queries = [
    're',
    'rel',
    'release',
    'release agent 001',
    'release agent 00',
    'zoé',
    'zoe ',
    'rhea',
    'rh',
    'r',
    'zzzz',
    '',
  ]
  for (const query of queries) {
    view.type(`@${query}`)
    const expected = baseAgents
      .filter(({ name }) => foldSearchText(name).includes(foldSearchText(query)))
      .slice(0, 5)
    expect(options(view.root).map((option) => option.textContent)).toEqual(
      agentLabels(expected, ({ name }) => name)
    )
  }
  view.type('@rhea')
  expect(options(view.root).map((option) => option.textContent)).toEqual([
    'Rhea · 1a2b',
    'Rhea · 9f8e',
  ])
})

test('keyboard selection still picks the lit Agent and a changed catalog refreshes the list', async () => {
  const view = mount(baseAgents.slice(0, 12))
  view.type('@rhea')
  await until(() => options(view.root).length === 2, 'the matching mentions')
  view.field.focus()
  const arrow = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
  view.field.dispatchEvent(arrow)
  flush()
  expect(arrow.defaultPrevented).toBe(true)
  expect(
    document.getElementById(view.field.getAttribute('aria-activedescendant') ?? '')?.textContent
  ).toBe('Rhea · 1a2b')
  const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  view.field.dispatchEvent(enter)
  flush()
  expect(enter.defaultPrevented).toBe(true)
  expect(view.draft()).toBe('@Rhea ')

  view.type('@new')
  expect(options(view.root)).toHaveLength(0)
  view.setAgents([
    { id: 'new-agent', name: 'New Agent' } as AgentSummary,
    ...baseAgents.slice(0, 12),
  ])
  flush()
  expect(options(view.root).map((option) => option.textContent)).toEqual(['New Agent'])
})
