import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { buildSceneGraph, createSceneEntityRegistry, layoutSceneGraph } =
  await import('@adea-ai/app-core/scene-graph')
const {
  createSceneMapBinding,
  mapSceneLayout,
  markSelectedArea,
  placeSceneHandles,
  safeAvatarHref,
  initials,
} = await import('../../src/virtual-scene-binding')
type Snapshot = Parameters<typeof buildSceneGraph>[0]
type Entity = ReturnType<typeof buildSceneGraph>['entities'][number]

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agent = (
  workspaceId: string,
  id: string,
  name: string,
  extra: Record<string, unknown> = {}
) => ({
  id,
  workspaceId,
  name,
  lifecycleState: 'active' as const,
  profile: { state: 'available' as const },
  ...extra,
})

function snapshot(workspaceId = 'ws-1', overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    workspace: { id: workspaceId, name: workspaceId, scene: 'home' },
    runtime: 'online',
    agents: [
      agent(workspaceId, `${workspaceId}-octy`, 'Octy', {
        isWorkspaceLead: true,
        characterRef: 'character:octy',
        avatarRef: 'https://cdn.example.test/octy.png',
      }),
      agent(workspaceId, `${workspaceId}-writer`, 'Writer'),
    ],
    conversations: [
      {
        id: `${workspaceId}-direct`,
        workspaceId,
        kind: 'direct_agent',
        title: 'Writer',
        lifecycleState: 'active',
        agentId: `${workspaceId}-writer`,
        participants: [{ kind: 'agent', agentId: `${workspaceId}-writer` }],
      },
    ],
    threads: [],
    turns: [
      {
        conversationId: `${workspaceId}-direct`,
        turn: { intentId: `${workspaceId}-int`, state: 'running', availability: 'available' },
      },
    ],
    childJobs: [],
    tasks: [],
    ...overrides,
  }
}

const SVG = 'http://www.w3.org/2000/svg'
let areas: SVGGElement
let points: SVGGElement
let activated: string[]
const handles: { group: unknown; listeners: unknown[] }[] = []

beforeEach(() => {
  document.body.innerHTML = ''
  const svg = document.createElementNS(SVG, 'svg')
  areas = document.createElementNS(SVG, 'g')
  points = document.createElementNS(SVG, 'g')
  svg.append(areas, points)
  document.body.append(svg)
  activated = []
  handles.length = 0
})

function mount() {
  const binding = createSceneMapBinding(
    { areas, points },
    { activate: (entity: Entity) => activated.push(entity.id) }
  )
  const registry = createSceneEntityRegistry({
    ...binding,
    create: (entity: Entity) => {
      const handle = binding.create(entity)
      handles.push(handle)
      return handle
    },
  })
  const show = (next: Snapshot | undefined) => {
    const graph = next ? buildSceneGraph(next) : undefined
    registry.apply(graph)
    if (graph)
      placeSceneHandles(
        graph.entities,
        registry.get,
        mapSceneLayout(graph.entities, layoutSceneGraph(graph))
      )
    return graph
  }
  return { registry, show }
}

/** The commons' agents that are drawn; Writer stands in its own conversation. */
const drawnInCommons = () =>
  [...points.querySelectorAll<SVGGElement>('[data-kind="agent"]')].filter(
    (group) => !group.hasAttribute('display') && !group.dataset.sceneEntity!.endsWith('writer')
  )
const node = (id: string) => document.querySelector<SVGGElement>(`[data-scene-entity="${id}"]`)

describe('workspace map binding (#24, #25)', () => {
  test('renders the commons, each conversation area, each agent and each turn once', () => {
    const { show } = mount()
    show(snapshot())
    expect(areas.querySelectorAll('[data-kind="workspace"]')).toHaveLength(1)
    expect(areas.querySelectorAll('[data-kind="conversation"]')).toHaveLength(1)
    expect(points.querySelectorAll('[data-kind="agent"]')).toHaveLength(2)
    expect(points.querySelectorAll('[data-kind="turn"]')).toHaveLength(1)
    const lead = node('agent:ws-1-octy')!
    expect(lead.dataset.role).toBe('lead')
    expect(lead.getAttribute('aria-label')).toBe('Octy, workspace lead, idle')
    expect(node('agent:ws-1-writer')!.getAttribute('aria-label')).toBe('Writer, working')
    expect(node('conversation:ws-1-direct')!.getAttribute('transform')).toMatch(/^translate\(/)
  })

  test('a name reads as drawn: initials are decoration and an area only says what it is', () => {
    const { show } = mount()
    show(snapshot())
    expect(
      node('agent:ws-1-writer')!.querySelector('[data-initials]')!.getAttribute('aria-hidden')
    ).toBe('true')
    // Activating an area selects it, so its name promises no other view.
    expect(node('conversation:ws-1-direct')!.getAttribute('aria-label')).toBe(
      'Writer conversation, working'
    )
  })

  test('a missing character uses the explicit default; a failed avatar falls back too', () => {
    const { show } = mount()
    show(snapshot())
    const writer = node('agent:ws-1-writer')!
    expect(writer.dataset.character).toBe('fallback')
    expect(writer.querySelector('image')).toBeNull()
    expect(writer.querySelector('[data-initials]')?.textContent).toBe('WR')
    const octy = node('agent:ws-1-octy')!
    expect(octy.dataset.character).toBe('character')
    const image = octy.querySelector('image')!
    image.dispatchEvent(new Event('error'))
    expect(octy.querySelector('image')).toBeNull()
    expect(octy.dataset.avatar).toBe('unavailable')
    // The initials ring stays: the map never blocks on an asset.
    expect(octy.querySelector('[data-initials]')?.textContent).toBe('OC')
  })

  test('name and presentation changes update the same nodes in place', () => {
    const { show } = mount()
    show(snapshot())
    const before = node('agent:ws-1-writer')
    const next = snapshot()
    show({
      ...next,
      agents: next.agents.map((a) => (a.name === 'Writer' ? { ...a, name: 'Editor' } : a)),
      turns: next.turns.map((t) => ({
        ...t,
        turn: { ...t.turn, state: 'awaiting_input' as const },
      })),
    })
    const after = node('agent:ws-1-writer')
    expect(after).toBe(before)
    expect(after!.querySelector('[data-label]')?.textContent).toBe('Editor')
    expect(after!.dataset.status).toBe('awaiting_input')
    expect(node('turn:ws-1-int')!.dataset.status).toBe('awaiting_input')
  })

  test('work carries the pulse hint; waiting shows a static badge (#25)', () => {
    const { show } = mount()
    show(snapshot())
    const turn = node('turn:ws-1-int')!
    expect(turn.dataset.animation).toBe('work')
    expect(turn.querySelector('[data-body]')).not.toBeNull()
    expect(turn.querySelector('[data-badge]')?.getAttribute('display')).toBe('none')
    const next = snapshot()
    show({
      ...next,
      turns: next.turns.map((t) => ({
        ...t,
        turn: { ...t.turn, state: 'awaiting_input' as const },
      })),
    })
    expect(turn.dataset.animation).toBe('wait')
    expect(turn.querySelector('[data-badge]')?.hasAttribute('display')).toBe(false)
    expect(node('agent:ws-1-writer')!.querySelector('[data-badge]')?.hasAttribute('display')).toBe(
      false
    )
  })

  test('the selected area is current, outlined and raised; the rest are not', () => {
    const { show } = mount()
    show(snapshot())
    const area = node('conversation:ws-1-direct')!
    markSelectedArea(areas, 'conversation:ws-1-direct')
    expect(area.getAttribute('aria-current')).toBe('true')
    expect(area.querySelector('[data-area]')?.getAttribute('class')).toBe(
      'fill-accent stroke-ring drop-shadow-md'
    )
    markSelectedArea(areas, null)
    expect(area.hasAttribute('aria-current')).toBe(false)
    expect(area.querySelector('[data-area]')?.getAttribute('class')).toBe(
      'fill-card stroke-current'
    )
  })

  test('marking the selection again writes nothing; moving it writes only the two areas', () => {
    const { show } = mount()
    show(snapshot())
    markSelectedArea(areas, 'conversation:ws-1-direct')
    const observer = new MutationObserver(() => {})
    observer.observe(areas, { subtree: true, attributes: true })
    const written = () =>
      new Set(
        observer
          .takeRecords()
          .map((record) =>
            (record.target as Element)
              .closest('[data-scene-entity]')
              ?.getAttribute('data-scene-entity')
          )
      )
    markSelectedArea(areas, 'conversation:ws-1-direct')
    expect(written()).toEqual(new Set())
    markSelectedArea(areas, null)
    expect(written()).toEqual(new Set(['conversation:ws-1-direct']))
    observer.disconnect()
  })

  test('activating an area, an agent or a marker reports the entity, by click or by key', () => {
    const { show } = mount()
    show(snapshot())
    node('conversation:ws-1-direct')!.dispatchEvent(new MouseEvent('click'))
    node('agent:ws-1-octy')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    node('turn:ws-1-int')!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }))
    node('turn:ws-1-int')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    expect(activated).toEqual(['conversation:ws-1-direct', 'agent:ws-1-octy', 'turn:ws-1-int'])
  })

  test('agent removal disposes its node and listeners', () => {
    const { show } = mount()
    show(snapshot())
    const writer = node('agent:ws-1-writer')!
    const next = snapshot()
    show({ ...next, agents: next.agents.filter((a) => a.name !== 'Writer') })
    expect(writer.isConnected).toBe(false)
    expect(node('agent:ws-1-writer')).toBeNull()
  })

  test('an area draws the agents that fit in it and counts the rest, busy agents first', () => {
    const { show } = mount()
    const crowd = Array.from({ length: 16 }, (_, n) =>
      agent('ws-1', `ws-1-crowd-${String(n).padStart(2, '0')}`, `Crowd ${n}`)
    )
    const base = snapshot()
    show({
      ...base,
      agents: [...base.agents, ...crowd],
      conversations: [
        ...base.conversations,
        {
          id: 'ws-1-group',
          workspaceId: 'ws-1',
          kind: 'group',
          title: 'Launch',
          lifecycleState: 'active',
          participants: [{ kind: 'agent', agentId: 'ws-1-crowd-15' }],
        },
      ],
      turns: [],
    })
    const commons = areas.querySelector('[data-kind="workspace"]')!
    // Ten places in an area: the lead, eight more and the count of the other eight.
    expect(drawnInCommons()).toHaveLength(9)
    expect(node('agent:ws-1-octy')!.hasAttribute('display')).toBe(false)
    const count = commons.querySelector('[data-hidden-agents]')!
    expect(count.querySelector('text')!.textContent).toBe('+8')
    expect(count.querySelector('title')!.textContent).toContain('Crowd 15')
    const top = Number(/ ([\d.]+)\)/.exec(commons.getAttribute('transform')!)![1])
    for (const group of drawnInCommons())
      expect(Number(/ ([\d.]+)\)/.exec(group.getAttribute('transform')!)![1])).toBeLessThan(
        top + 150 - 30
      )
    // In rows there is no room for names: the initials and the tooltip name each agent.
    const name = () => node('agent:ws-1-octy')!.querySelector('[data-label]')!
    expect(name().getAttribute('display')).toBe('none')
    show(base)
    expect(commons.querySelector('[data-hidden-agents]')).toBeNull()
    expect(name().hasAttribute('display')).toBe(false)
  })

  test('repeated workspace switches leave no nodes or listeners behind (#27)', () => {
    const { registry, show } = mount()
    let size = 0
    for (let round = 0; round < 20; round++) {
      const graph = show(snapshot(round % 2 === 0 ? 'ws-a' : 'ws-b'))!
      size = graph.entities.length
      expect(registry.size).toBe(size)
      expect(document.querySelectorAll('[data-scene-entity]')).toHaveLength(size)
    }
    registry.clear()
    expect(registry.size).toBe(0)
    expect(document.querySelectorAll('[data-scene-entity]')).toHaveLength(0)
    // Every handle ever created released its node and every listener it added.
    expect(handles.length).toBeGreaterThan(size * 10)
    expect(
      handles.filter((handle) => handle.group !== null || handle.listeners.length > 0)
    ).toEqual([])
    expect(registry.diagnostics).toEqual([])
  })
})

describe('asset references', () => {
  test('load avatars only from https, the app origin or an inline image', () => {
    expect(safeAvatarHref('https://cdn.example.test/a.png')).toBe('https://cdn.example.test/a.png')
    expect(safeAvatarHref('/avatars/a.png')).toBe('/avatars/a.png')
    expect(safeAvatarHref('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA')
    expect(safeAvatarHref('//evil.test/a.png')).toBeUndefined()
    expect(safeAvatarHref('http://cdn.example.test/a.png')).toBeUndefined()
    expect(safeAvatarHref('javascript:alert(1)')).toBeUndefined()
    expect(safeAvatarHref('data:image/svg+xml,<svg/>')).toBeUndefined()
    expect(safeAvatarHref('artifact:quarantined')).toBeUndefined()
    expect(safeAvatarHref(undefined)).toBeUndefined()
  })
  test('initials', () => {
    expect(initials('Octy')).toBe('OC')
    expect(initials('Release manager')).toBe('RM')
    expect(initials('  ')).toBe('?')
  })
})
