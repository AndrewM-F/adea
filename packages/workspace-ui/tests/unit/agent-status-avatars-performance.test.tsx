// Large Agent status/avatar fixture: badge projections and avatar marks keep status labels,
// fallbacks and DOM stable while avoiding repeated freezing, formatting, validation and broad
// avatar invalidations across refreshes and updates.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush, For } = await import('solid-js')
const { AgentStatusBadge, agentStatusModel } = await import('../../src/agent-status')
const {
  AGENT_AVATARS_STORAGE_KEY,
  AgentAvatarMark,
  agentAvatarSrc,
  normalizeAgentAvatars,
  readAgentAvatars,
  setAgentAvatar,
  uploadedAgentAvatar,
} = await import('../../src/agent-avatars')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
const clearStoredAvatars = () => {
  for (const id of Object.keys(readAgentAvatars())) setAgentAvatar(id, '')
  flush()
}

afterAll(async () => {
  clearStoredAvatars()
  localStorage.removeItem(AGENT_AVATARS_STORAGE_KEY)
  await GlobalRegistrator.unregister()
})

const COUNT = 240
const PHOTO_A = 'data:image/webp;base64,UklGRg=='
const PHOTO_B = 'data:image/webp;base64,UklGRw=='
const agentId = (index: number) => `agent-${String(index).padStart(4, '0')}`
const uploaded = Array.from({ length: COUNT }, (_, index) => index).filter(
  (index) => index % 4 === 0
)

const lifecycleStates = [
  'active',
  'active',
  'active',
  'configuration_error',
  'draft',
  'archived',
] as const
const profileStates = [
  'available',
  'available',
  'available',
  'missing',
  'deprecated',
  'revoked',
  'incompatible',
  'unapproved',
  'unavailable',
] as const

function makeAgent(index: number): AgentSummary {
  const external =
    index % 13 === 11
      ? {
          provider: 'grok_bot' as const,
          state: (['ready', 'pending', 'revoked'] as const)[index % 3]!,
          webhookSet: true,
          sharedContext: true,
        }
      : index % 17 === 16
        ? {
            provider: 'openai_dot' as const,
            state: (['ready', 'pending', 'revoked'] as const)[index % 3]!,
            webhookSet: true,
            sharedContext: true,
          }
        : undefined
  return {
    createdAt: '2026-12-14T00:00:00.000Z',
    id: agentId(index),
    isWorkspaceLead: index === 0,
    lifecycleState: lifecycleStates[index % lifecycleStates.length]!,
    name: `Agent ${index}`,
    presentationMetadata: {},
    profile: {
      id: `profile-${index % 5}`,
      state: profileStates[index % profileStates.length]!,
      version: 'v1',
    },
    updatedAt: '2026-12-14T00:00:00.000Z',
    workspaceId: 'workspace-1',
    ...(index % 7 === 0 ? { avatarRef: `https://example.test/avatar-${index}.png` } : {}),
    ...(external ? { external } : {}),
  }
}

const fixture: readonly AgentSummary[] = Array.from({ length: COUNT }, (_, index) =>
  makeAgent(index)
)

const cloneAgent = (agent: AgentSummary): AgentSummary => ({
  ...agent,
  presentationMetadata: { ...agent.presentationMetadata },
  profile: { ...agent.profile },
  ...(agent.external ? { external: { ...agent.external } } : {}),
})
const cloneAgents = (agents: readonly AgentSummary[]) => agents.map(cloneAgent)

const unchangedFixture = cloneAgents(fixture)
const statusChangedFixture = unchangedFixture.map((agent, index) =>
  index === 1 ? { ...agent, profile: { ...agent.profile, state: 'unavailable' as const } } : agent
)

type Stats = { counting: boolean; avatarComputations: number }
type FieldCounts = Record<string, number>

function countAgent(agent: AgentSummary, fields: FieldCounts): AgentSummary {
  const read = (name: string) => {
    fields[name] = (fields[name] ?? 0) + 1
  }
  const profile = new Proxy(
    { ...agent.profile },
    {
      get(target, property, receiver) {
        if (typeof property === 'string') read(`profile.${property}`)
        return Reflect.get(target, property, receiver)
      },
    }
  )
  const external = agent.external
    ? new Proxy(
        { ...agent.external },
        {
          get(target, property, receiver) {
            if (typeof property === 'string') read(`external.${property}`)
            return Reflect.get(target, property, receiver)
          },
        }
      )
    : undefined
  const target: AgentSummary = {
    ...agent,
    profile,
    ...(external ? { external } : {}),
  }
  return new Proxy(target, {
    get(value, property, receiver) {
      if (typeof property === 'string') read(property)
      return Reflect.get(value, property, receiver)
    },
  })
}

function readAvatarSrc(agent: () => AgentSummary, stats: Stats): string | undefined {
  if (stats.counting) stats.avatarComputations += 1
  return agentAvatarSrc(agent())
}

const ROW_INDICES = Array.from({ length: COUNT }, (_, index) => index)

function AgentList(props: {
  agents: () => readonly AgentSummary[]
  selected: () => string
  stats: Stats
}) {
  return (
    <ul data-agent-list="">
      <For each={ROW_INDICES}>
        {(index) => {
          const agent = () => props.agents()[index]!
          return (
            <li
              data-agent-row={agent().id}
              aria-selected={props.selected() === agent().id ? 'true' : 'false'}
            >
              <span data-slot="agent-avatar">
                <AgentAvatarMark src={readAvatarSrc(agent, props.stats)} class="size-5" />
              </span>
              <AgentStatusBadge
                agent={agent()}
                short={index % 3 === 0}
                blocked={index % 11 === 0 ? 'No model can run on this machine yet.' : undefined}
              />
            </li>
          )
        }}
      </For>
    </ul>
  )
}

function mountList(initial: readonly AgentSummary[], stats: Stats, selectedId = agentId(3)) {
  const [agents, setAgents] = createSignal(initial)
  const [selected, setSelected] = createSignal(selectedId)
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => <AgentList agents={agents} selected={selected} stats={stats} />,
    root
  )
  flush()
  disposers.push(() => {
    dispose()
    root.remove()
  })
  return { root, setAgents, setSelected }
}

type Counts = {
  freezes: number
  regexTests: number
  avatarRegexTests: number
  entries: number
  entryPairs: number
  keys: number
  keyScans: number
  slices: number
  maps: number
  filters: number
  parses: number
  stringifies: number
}

function emptyCounts(): Counts {
  return {
    freezes: 0,
    regexTests: 0,
    avatarRegexTests: 0,
    entries: 0,
    entryPairs: 0,
    keys: 0,
    keyScans: 0,
    slices: 0,
    maps: 0,
    filters: 0,
    parses: 0,
    stringifies: 0,
  }
}

function instrument() {
  const counts = emptyCounts()
  const originalFreeze = Object.freeze
  const originalEntries = Object.entries
  const originalKeys = Object.keys
  const originalSlice = Array.prototype.slice
  const originalMap = Array.prototype.map
  const originalFilter = Array.prototype.filter
  const originalParse = JSON.parse
  const originalStringify = JSON.stringify
  const originalTest = RegExp.prototype.test
  const spies = [
    spyOn(Object, 'freeze').mockImplementation((value: object) => {
      counts.freezes += 1
      return originalFreeze(value)
    }),
    spyOn(Object, 'entries').mockImplementation((value: object) => {
      counts.entries += 1
      const entries = originalEntries(value)
      counts.entryPairs += entries.length
      return entries
    }),
    spyOn(Object, 'keys').mockImplementation((value: object) => {
      counts.keys += 1
      const keys = originalKeys(value)
      counts.keyScans += keys.length
      return keys
    }),
    spyOn(Array.prototype, 'slice').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['slice']>
    ) {
      counts.slices += 1
      return originalSlice.apply(this, args)
    }),
    spyOn(Array.prototype, 'map').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['map']>
    ) {
      counts.maps += 1
      return originalMap.apply(this, args)
    }),
    spyOn(Array.prototype, 'filter').mockImplementation(function (
      this: unknown[],
      ...args: Parameters<Array<unknown>['filter']>
    ) {
      counts.filters += 1
      return originalFilter.apply(this, args)
    }),
    spyOn(JSON, 'parse').mockImplementation((text: string) => {
      counts.parses += 1
      return originalParse(text)
    }),
    spyOn(JSON, 'stringify').mockImplementation((value: unknown) => {
      counts.stringifies += 1
      return originalStringify(value)
    }),
    spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, value: string) {
      counts.regexTests += 1
      if (
        this.source.includes('data:image') ||
        this.source.includes('A-Za-z0-9_-') ||
        this.source.includes('A-Za-z0-9+/')
      )
        counts.avatarRegexTests += 1
      return originalTest.call(this, value)
    }),
  ]
  return {
    counts,
    snapshot: () => ({ ...counts }),
    restore: () => {
      for (const spy of spies) spy.mockRestore()
    },
  }
}

const quantile = (values: readonly number[], fraction: number) => {
  const sorted = values.toSorted((one, two) => one - two)
  const index = Math.min(sorted.length - 1, Math.round(fraction * (sorted.length - 1)))
  return sorted[index]!
}

const summarize = (samples: readonly number[]) => ({
  median: quantile(samples, 0.5),
  p95: quantile(samples, 0.95),
})

test('large Agent list keeps status/avatar work bounded across mount, refresh, status update and avatar selection', () => {
  // Tests share the module registry, so seed through the public store rather than storage.
  clearStoredAvatars()
  for (const index of uploaded) setAgentAvatar(agentId(index), PHOTO_A)
  flush()

  const fieldCounts: FieldCounts = {}
  const clearFields = () => {
    for (const key of Object.keys(fieldCounts)) delete fieldCounts[key]
  }
  const stats: Stats = { counting: true, avatarComputations: 0 }
  const countedFixture = fixture.map((agent) => countAgent(agent, fieldCounts))
  const countedUnchanged = unchangedFixture.map((agent) => countAgent(agent, fieldCounts))
  const countedStatus = statusChangedFixture.map((agent) => countAgent(agent, fieldCounts))

  const measure = (action: () => void) => {
    clearFields()
    stats.avatarComputations = 0
    const counters = instrument()
    try {
      action()
      flush()
      return {
        counts: counters.snapshot(),
        avatarComputations: stats.avatarComputations,
        fields: { ...fieldCounts },
      }
    } finally {
      counters.restore()
    }
  }

  // Mount: proxy reads and spies cover initial storage read, status projection and avatar marks.
  let mounted!: ReturnType<typeof mountList>
  const mountMeasure = measure(() => {
    mounted = mountList(countedFixture, stats)
  })
  const root = mounted.root
  const focusGuard = document.createElement('div')
  focusGuard.tabIndex = 0
  root.append(focusGuard)
  focusGuard.focus()
  expect(root.querySelectorAll('li[data-agent-row]')).toHaveLength(COUNT)
  expect(root.querySelectorAll('[data-slot="status-chip"]').length).toBeGreaterThan(0)
  expect(root.querySelectorAll('[data-agent-avatar]').length).toBeGreaterThanOrEqual(
    uploaded.length
  )

  const firstRow = root.querySelector(`li[data-agent-row="${agentId(0)}"]`)!
  const secondRow = root.querySelector(`li[data-agent-row="${agentId(1)}"]`)!
  const secondStatusBefore = secondRow.querySelector('[data-slot="status-chip"]')?.textContent
  const thirdRow = root.querySelector(`li[data-agent-row="${agentId(4)}"]`)!
  const fourthRow = root.querySelector(`li[data-agent-row="${agentId(8)}"]`)!

  // Unchanged refresh: every row receives a fresh equal Agent object.
  const refreshMeasure = measure(() => mounted.setAgents(countedUnchanged))
  expect(root.querySelector(`li[data-agent-row="${agentId(0)}"]`)).toBe(firstRow)
  expect(root.querySelector(`li[data-agent-row="${agentId(1)}"]`)).toBe(secondRow)
  expect(secondRow.querySelector('[data-slot="status-chip"]')?.textContent).toBe(secondStatusBefore)
  expect(document.activeElement).toBe(focusGuard)

  // One status update, again through fresh equal objects for the rest of the list.
  const statusMeasure = measure(() => mounted.setAgents(countedStatus))
  expect(root.querySelector(`li[data-agent-row="${agentId(1)}"]`)).toBe(secondRow)
  expect(secondRow.querySelector('[data-slot="status-chip"]')?.textContent).toContain(
    'Profile unavailable'
  )
  expect(secondRow.querySelector('[data-slot="status-chip"]')?.textContent).not.toBe(
    secondStatusBefore
  )
  expect(document.activeElement).toBe(focusGuard)

  // Selection: pick another row and choose its uploaded image.
  const selectionMeasure = measure(() => {
    mounted.setSelected(agentId(4))
    setAgentAvatar(agentId(4), PHOTO_B)
  })
  expect(root.querySelector(`li[data-agent-row="${agentId(4)}"]`)).toBe(thirdRow)
  expect(root.querySelector(`li[data-agent-row="${agentId(8)}"]`)).toBe(fourthRow)
  expect(thirdRow.getAttribute('aria-selected')).toBe('true')
  expect(fourthRow.getAttribute('aria-selected')).toBe('false')
  expect(thirdRow.querySelector('img[data-agent-avatar]')?.getAttribute('src')).toBe(PHOTO_B)
  expect(fourthRow.querySelector('img[data-agent-avatar]')?.getAttribute('src')).toBe(PHOTO_A)
  expect(document.activeElement).toBe(focusGuard)

  // Warm timing on plain objects, isolating operations from fixture cloning.
  const timingStats: Stats = { counting: false, avatarComputations: 0 }
  const mountSamples: number[] = []
  for (let sample = 0; sample < 17; sample += 1) {
    const host = document.createElement('div')
    document.body.append(host)
    const started = performance.now()
    const dispose = render(
      () => <AgentList agents={() => fixture} selected={() => agentId(3)} stats={timingStats} />,
      host
    )
    flush()
    const duration = performance.now() - started
    dispose()
    host.remove()
    if (sample >= 2) mountSamples.push(duration)
  }

  const timingMounted = mountList(fixture, timingStats)
  const unchangedClones = Array.from({ length: 17 }, () => cloneAgents(fixture))
  const statusClones = Array.from({ length: 17 }, () => {
    const next = cloneAgents(fixture)
    next[1] = { ...next[1]!, profile: { ...next[1]!.profile, state: 'unavailable' } }
    return next
  })
  const timeScenario = (reset: () => void, action: () => void, samples = 15) => {
    const timings: number[] = []
    for (let sample = 0; sample < samples + 2; sample += 1) {
      reset()
      flush()
      const started = performance.now()
      action()
      flush()
      const duration = performance.now() - started
      if (sample >= 2) timings.push(duration)
    }
    return timings
  }
  let refreshIndex = 0
  const refreshSamples = timeScenario(
    () => timingMounted.setAgents(fixture),
    () => timingMounted.setAgents(unchangedClones[refreshIndex++]!)
  )
  let statusIndex = 0
  const statusSamples = timeScenario(
    () => timingMounted.setAgents(fixture),
    () => timingMounted.setAgents(statusClones[statusIndex++]!)
  )
  setAgentAvatar(agentId(4), PHOTO_A)
  flush()
  const selectionSamples = timeScenario(
    () => {
      timingMounted.setSelected(agentId(3))
      setAgentAvatar(agentId(4), PHOTO_A)
    },
    () => {
      timingMounted.setSelected(agentId(4))
      setAgentAvatar(agentId(4), PHOTO_B)
    }
  )

  const summary = {
    counts: {
      mount: mountMeasure,
      refresh: refreshMeasure,
      status: statusMeasure,
      selection: selectionMeasure,
    },
    timing: {
      mount: summarize(mountSamples),
      refresh: summarize(refreshSamples),
      status: summarize(statusSamples),
      selection: summarize(selectionSamples),
    },
  }
  if (process.env.ADEA_PERF_REPORT) console.log(JSON.stringify(summary, null, 2))

  // Equivalence checks kept after the benchmark output so a baseline run still reports counts.
  expect(refreshSamples).toHaveLength(15)
  expect(statusSamples).toHaveLength(15)
  expect(selectionSamples).toHaveLength(15)
  expect(document.activeElement).toBe(focusGuard)
  const base = agentStatusModel(fixture[1]!)
  expect(agentStatusModel(cloneAgent(fixture[1]!))).toBe(base)
  expect(Object.isFrozen(base)).toBe(true)
  expect(Object.isFrozen(base.configuration)).toBe(true)
  expect(Object.keys(base.configuration)).toEqual(['label', 'short', 'tone', 'detail'])
  expect(uploadedAgentAvatar(agentId(4))).toBe(PHOTO_B)
  expect(agentAvatarSrc({ id: agentId(4) })).toBe(PHOTO_B)
  expect(normalizeAgentAvatars({ [agentId(0)]: PHOTO_A })).toEqual({ [agentId(0)]: PHOTO_A })
  expect(secondRow.querySelector('[data-slot="status-chip"]')?.textContent).toBe(
    'Profile unavailable'
  )
  expect(firstRow.querySelector('[data-slot="status-chip"]')?.textContent).toContain('Needs setup')

  const fieldTotal = (fields: FieldCounts) =>
    Object.values(fields).reduce((sum, count) => sum + count, 0)
  expect(mountMeasure.counts.freezes).toBeLessThanOrEqual(2)
  expect(mountMeasure.avatarComputations).toBeLessThanOrEqual(COUNT + 2)
  expect(mountMeasure.counts.avatarRegexTests).toBeLessThanOrEqual(130)
  expect(fieldTotal(mountMeasure.fields)).toBeLessThanOrEqual(2_400)
  expect(refreshMeasure.counts.freezes).toBe(0)
  expect(refreshMeasure.counts.entries).toBe(0)
  expect(refreshMeasure.counts.maps).toBe(0)
  expect(refreshMeasure.counts.keys).toBe(0)
  expect(refreshMeasure.counts.slices).toBe(0)
  expect(refreshMeasure.counts.filters).toBe(0)
  expect(refreshMeasure.avatarComputations).toBeLessThanOrEqual(COUNT + 2)
  expect(fieldTotal(refreshMeasure.fields)).toBeLessThanOrEqual(2_400)
  expect(statusMeasure.counts.freezes).toBe(0)
  expect(statusMeasure.counts.entries).toBeLessThanOrEqual(2)
  expect(statusMeasure.counts.maps).toBeLessThanOrEqual(2)
  expect(statusMeasure.counts.slices).toBe(0)
  expect(statusMeasure.counts.filters).toBe(0)
  expect(statusMeasure.avatarComputations).toBeLessThanOrEqual(COUNT + 2)
  expect(fieldTotal(statusMeasure.fields)).toBeLessThanOrEqual(2_400)
  expect(selectionMeasure.counts.freezes).toBe(0)
  expect(selectionMeasure.counts.entries).toBe(0)
  expect(selectionMeasure.counts.maps).toBe(0)
  expect(selectionMeasure.counts.slices).toBe(0)
  expect(selectionMeasure.counts.filters).toBe(0)
  expect(selectionMeasure.counts.avatarRegexTests).toBeLessThanOrEqual(4)
  expect(selectionMeasure.avatarComputations).toBeLessThanOrEqual(4)
  expect(fieldTotal(selectionMeasure.fields)).toBeLessThanOrEqual(700)
  expect(typeof AgentStatusBadge).toBe('function')
  expect(typeof mounted.setAgents).toBe('function')
}, 30_000)
