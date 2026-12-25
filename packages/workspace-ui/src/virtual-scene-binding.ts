import {
  isActiveStatus,
  type SceneEntity,
  type SceneEntityBinding,
  type SceneEntityId,
  type SceneLayout,
  type ScenePlacement,
  type ScenePoint,
  type SceneTone,
} from '@adea-ai/app-core/scene-graph'

/**
 * The workspace map's scene binding (M26.02/M26.03, #24, #25): one SVG group per placed scene
 * entity, created, updated, moved and disposed by the scene-entity registry. A handle owns its DOM
 * nodes and listeners and releases all of them on dispose, so a conversation switch, an agent
 * removal or a workspace switch leaves nothing behind. Entities the map does not draw (threads,
 * tasks) get an empty handle.
 */
export type SceneMapHandle = {
  group: SVGGElement | null
  /** Listeners this handle added, removed on dispose. */
  listeners: (readonly [EventTarget, string, EventListener])[]
  placementKey?: string
}

export type SceneMapActions = Readonly<{
  /** The person activated an entity: a conversation area, an agent or a turn marker. */
  activate(entity: SceneEntity): void
}>

const SVG = 'http://www.w3.org/2000/svg'

const SCENE_TONE_CLASS: Readonly<Record<SceneTone, string>> = {
  neutral: 'text-muted-foreground',
  active: 'text-primary',
  attention: 'text-warning',
  danger: 'text-destructive',
  success: 'text-success',
  muted: 'text-muted-foreground/60',
}

const DRAWN = new Set(['workspace', 'conversation', 'agent', 'turn', 'child_job'])

/** Avatar images load only from https, the app's own origin, or an inline image. */
export function safeAvatarHref(ref: string | undefined): string | undefined {
  if (!ref) return undefined
  if (ref.startsWith('/') && !ref.startsWith('//')) return ref
  if (/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(ref)) return ref
  try {
    return new URL(ref).protocol === 'https:' ? ref : undefined
  } catch {
    return undefined
  }
}

export function initials(label: string): string {
  const words = label.trim().split(/\s+/).filter(Boolean)
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? '?').slice(0, 2)
  return letters.toUpperCase()
}

const STATUS_COPY: Readonly<Record<string, string>> = {
  error: 'needs attention',
  awaiting_input: 'waiting for you',
  working: 'working',
  queued: 'queued',
  offline: 'machine offline',
  unavailable: 'unavailable',
  idle: 'idle',
  completed: 'done',
  cancelled: 'cancelled',
  archived: 'archived',
}

function sceneEntityDescription(entity: SceneEntity): string {
  const status = STATUS_COPY[entity.presentation.status] ?? entity.presentation.status
  switch (entity.detail.kind) {
    case 'workspace':
      return `${entity.label} commons`
    case 'conversation':
      return `${entity.label} conversation, ${status}`
    case 'agent':
      return `${entity.label}${entity.detail.role === 'lead' ? ', workspace lead' : ''}, ${status}`
    case 'turn':
      return `Turn, ${status}`
    case 'child_job':
      return `${entity.label} job, ${status}`
    default:
      return entity.label
  }
}

function element<K extends keyof SVGElementTagNameMap>(
  name: K,
  attributes: Record<string, string> = {}
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, name)
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value)
  return node
}

function listen(handle: SceneMapHandle, target: EventTarget, type: string, fn: EventListener) {
  target.addEventListener(type, fn)
  handle.listeners.push([target, type, fn])
}

/**
 * SVG text neither wraps nor ellipsizes, so a long name would run over its neighbours: a label is
 * cut to the characters its place has room for (an area is 240 units wide, agents stand 44
 * apart). The group's `<title>` and accessible name keep the whole name.
 */
function fitLabel(entity: SceneEntity): string {
  const room = entity.detail.kind === 'agent' ? 7 : 22
  const letters = [...entity.label]
  return letters.length > room
    ? `${letters
        .slice(0, room - 1)
        .join('')
        .trimEnd()}…`
    : entity.label
}

function paint(group: SVGGElement, entity: SceneEntity) {
  const { presentation } = entity
  group.setAttribute('class', SCENE_TONE_CLASS[presentation.tone])
  group.dataset.status = presentation.status
  group.dataset.animation = presentation.animation
  group.dataset.indicator = presentation.indicator
  const label = sceneEntityDescription(entity)
  if (group.getAttribute('role') === 'button') group.setAttribute('aria-label', label)
  const title = group.querySelector('title')
  if (title) title.textContent = label
  const text = group.querySelector<SVGTextElement>('[data-label]')
  if (text) text.textContent = fitLabel(entity)
  const glyph = group.querySelector<SVGTextElement>('[data-initials]')
  if (glyph) glyph.textContent = initials(entity.label)
  // Waiting on the person is a static badge, never motion; working pulses through CSS on
  // `data-animation="work"`, which honours prefers-reduced-motion.
  const badge = group.querySelector('[data-badge]')
  if (presentation.status === 'awaiting_input') badge?.removeAttribute('display')
  else badge?.setAttribute('display', 'none')
}

function waitingBadge(x: number, y: number) {
  const badge = element('g', {
    'data-badge': '',
    transform: `translate(${x} ${y})`,
    display: 'none',
    'aria-hidden': 'true',
  })
  badge.append(
    element('circle', { r: '5', class: 'fill-warning stroke-background', 'stroke-width': '1.5' })
  )
  return badge
}

const AREA_CLASS = 'fill-card stroke-current'
const SELECTED_AREA_CLASS = 'fill-accent stroke-ring drop-shadow-md'

/**
 * Marks the conversation the workspace has selected (the same selection the Agent view sidebar
 * shows): an outline in the focus ring colour on a raised accent surface, and `aria-current`.
 */
export function markSelectedArea(areas: SVGGElement, entityId: string | null) {
  for (const group of areas.querySelectorAll<SVGGElement>('[data-kind="conversation"]')) {
    const selected = group.dataset.sceneEntity === entityId
    // Only the areas whose selection changed are written: this runs on every scene rebuild, and
    // rewriting every area restyled a thousand-area map on each message event.
    if (selected === (group.dataset.selected === 'true')) continue
    const rect = group.querySelector('[data-area]')
    if (selected) {
      group.setAttribute('aria-current', 'true')
      group.dataset.selected = 'true'
    } else {
      group.removeAttribute('aria-current')
      delete group.dataset.selected
    }
    rect?.setAttribute('class', selected ? SELECTED_AREA_CLASS : AREA_CLASS)
    rect?.setAttribute('stroke-width', selected ? '2.5' : '1.5')
  }
}

function interactive(handle: SceneMapHandle, actions: SceneMapActions) {
  const group = handle.group!
  group.setAttribute('role', 'button')
  group.setAttribute('tabindex', '0')
  group.style.cursor = 'pointer'
  // The handler reads the current entity from the group, so an update never re-binds listeners.
  const current = () => (group as SVGGElement & { sceneEntity?: SceneEntity }).sceneEntity!
  listen(handle, group, 'click', () => actions.activate(current()))
  listen(handle, group, 'keydown', (event) => {
    const key = (event as KeyboardEvent).key
    if (key !== 'Enter' && key !== ' ') return
    event.preventDefault()
    actions.activate(current())
  })
}

function drawAgent(handle: SceneMapHandle, entity: SceneEntity) {
  const group = handle.group!
  if (entity.detail.kind !== 'agent') return
  const lead = entity.detail.role === 'lead'
  group.dataset.role = entity.detail.role
  group.append(
    element('circle', {
      r: lead ? '17' : '15',
      class: 'fill-background stroke-current',
      'stroke-width': lead ? '3' : '2',
      'data-body': '',
    }),
    waitingBadge(lead ? 13 : 11, lead ? -13 : -11),
    element('text', {
      'text-anchor': 'middle',
      'dominant-baseline': 'central',
      class: 'fill-foreground text-xs font-semibold',
      'data-initials': '',
      'aria-hidden': 'true',
    }),
    element('text', {
      y: lead ? '30' : '28',
      'text-anchor': 'middle',
      // In map units, not the text size: names stand 44 apart and would run into each other.
      'font-size': '11',
      class: 'fill-foreground',
      'data-label': '',
    })
  )
  applyAppearance(handle, entity)
}

/**
 * A character's look. Without a character reference, or when its avatar image is missing, refused
 * or fails to load, the agent shows the explicit default character (initials in a ring) and says so
 * in `data-character="fallback"`; it never blocks the map.
 */
function applyAppearance(handle: SceneMapHandle, entity: SceneEntity) {
  const group = handle.group!
  if (entity.detail.kind !== 'agent') return
  const { appearance } = entity.detail
  group.dataset.character = appearance.fallback ? 'fallback' : 'character'
  if (appearance.characterRef) group.dataset.characterRef = appearance.characterRef
  else delete group.dataset.characterRef
  const href = safeAvatarHref(appearance.avatarRef)
  let image = group.querySelector<SVGImageElement>('image')
  if (image?.getAttribute('href') === href) return
  image?.remove()
  delete group.dataset.avatar
  if (!href) return
  image = element('image', {
    href,
    x: '-14',
    y: '-14',
    width: '28',
    height: '28',
    'clip-path': 'circle(14px)',
    preserveAspectRatio: 'xMidYMid slice',
  })
  const loaded = image
  listen(handle, loaded, 'error', () => {
    loaded.remove()
    group.dataset.avatar = 'unavailable'
  })
  group.dataset.avatar = 'image'
  group.querySelector('[data-label]')?.before(loaded)
}

export function createSceneMapBinding(
  layers: Readonly<{ areas: SVGGElement; points: SVGGElement }>,
  actions: SceneMapActions
): SceneEntityBinding<SceneMapHandle> {
  return {
    create(entity) {
      const handle: SceneMapHandle = { group: null, listeners: [] }
      if (!DRAWN.has(entity.detail.kind)) return handle
      const group = element('g', { 'data-scene-entity': entity.id })
      group.dataset.kind = entity.detail.kind
      ;(group as SVGGElement & { sceneEntity?: SceneEntity }).sceneEntity = entity
      handle.group = group
      group.append(element('title'))
      switch (entity.detail.kind) {
        case 'workspace':
        case 'conversation':
          group.append(
            element('rect', {
              rx: '10',
              class:
                entity.detail.kind === 'workspace' ? 'fill-muted/50 stroke-current' : AREA_CLASS,
              'stroke-width': '1.5',
              'data-area': '',
            }),
            element('text', {
              x: '12',
              y: '20',
              class: 'fill-foreground text-xs font-medium',
              'data-label': '',
            }),
            element('text', {
              y: '20',
              'text-anchor': 'end',
              class: 'fill-muted-foreground text-xs',
              'data-overflow': '',
            })
          )
          if (entity.detail.kind === 'conversation') interactive(handle, actions)
          break
        case 'agent':
          drawAgent(handle, entity)
          interactive(handle, actions)
          break
        case 'turn':
          group.append(
            element('circle', { r: '7', class: 'fill-current', 'data-body': '' }),
            element('circle', { r: '10', class: 'fill-none stroke-current', 'data-ring': '' }),
            waitingBadge(8, -8)
          )
          interactive(handle, actions)
          break
        case 'child_job':
          group.append(element('circle', { r: '3.5', class: 'fill-current' }))
          break
      }
      paint(group, entity)
      // Areas sit under characters, markers and routes.
      if (entity.detail.kind === 'workspace' || entity.detail.kind === 'conversation')
        layers.areas.append(group)
      else layers.points.append(group)
      return handle
    },
    update(handle, entity) {
      if (!handle.group) return
      ;(handle.group as SVGGElement & { sceneEntity?: SceneEntity }).sceneEntity = entity
      paint(handle.group, entity)
      applyAppearance(handle, entity)
    },
    dispose(handle) {
      for (const [target, type, fn] of handle.listeners) target.removeEventListener(type, fn)
      handle.listeners.length = 0
      handle.group?.remove()
      handle.group = null
    },
  }
}

/** Room an agent takes under its centre: its circle and its name. */
const AGENT_DROP = 32

/** Who keeps a place in a crowded area: the lead, then agents with work or a problem, then the rest. */
function placeRank({ detail, presentation }: SceneEntity): number {
  if (detail.kind === 'agent' && detail.role === 'lead') return 0
  return isActiveStatus(presentation.status) || presentation.status === 'error' ? 1 : 2
}

type HiddenAgents = Readonly<{ at: ScenePoint; names: readonly string[] }>
export type SceneMapLayout = SceneLayout &
  Readonly<{
    hiddenAgents: ReadonlyMap<SceneEntityId, HiddenAgents>
    /** Areas whose agents stand in rows: no room for a name under each, only its initials. */
    crowded: ReadonlySet<SceneEntityId>
  }>

/**
 * The layout as the map draws it. An area holds as many agents as fit inside it; when more stand
 * there its last place counts the rest ("+7", their names in the tooltip). The lead and agents with
 * work or a question keep a place before idle ones. A route of a counted agent starts at the count.
 * The engine still receives every agent, from the layout itself.
 */
export function mapSceneLayout(
  entities: readonly SceneEntity[],
  layout: SceneLayout
): SceneMapLayout {
  const byArea = new Map<SceneEntityId, { entity: SceneEntity; at: ScenePoint }[]>()
  for (const entity of entities) {
    if (entity.detail.kind !== 'agent') continue
    const placement = layout.placements.get(entity.id)
    if (placement?.kind !== 'point') continue
    const members = byArea.get(placement.areaId)
    if (members) members.push({ entity, at: placement.at })
    else byArea.set(placement.areaId, [{ entity, at: placement.at }])
  }
  const hiddenAgents = new Map<SceneEntityId, HiddenAgents>()
  const crowded = new Set<SceneEntityId>()
  const placements = new Map(layout.placements)
  for (const [areaId, members] of byArea) {
    const area = layout.placements.get(areaId)
    if (area?.kind !== 'area') continue
    if (members.some(({ at }) => at.y !== members[0]!.at.y)) crowded.add(areaId)
    const bottom = area.rect.y + area.rect.height
    const slots = members.map(({ at }) => at).filter((at) => at.y + AGENT_DROP <= bottom)
    if (slots.length === members.length) continue
    slots.sort((a, b) => a.y - b.y || a.x - b.x)
    const count = slots.pop()
    if (!count) continue
    const placed = members.toSorted((a, b) => a.at.y - b.at.y || a.at.x - b.at.x)
    const kept = new Set(
      placed
        .toSorted((a, b) => placeRank(a.entity) - placeRank(b.entity))
        .slice(0, slots.length)
        .map(({ entity }) => entity.id)
    )
    const names: string[] = []
    let slot = 0
    for (const { entity } of placed) {
      const shown = kept.has(entity.id)
      placements.set(entity.id, {
        kind: 'point',
        entityId: entity.id,
        areaId,
        at: shown ? slots[slot++]! : count,
      })
      if (!shown) names.push(entity.label)
    }
    hiddenAgents.set(areaId, { at: count, names })
  }
  return { ...layout, placements, hiddenAgents, crowded }
}

/** Draws, updates or removes an area's count of the agents it has no room for. */
function countHiddenAgents(
  group: SVGGElement,
  origin: ScenePoint,
  hidden: HiddenAgents | undefined
) {
  let marker = group.querySelector<SVGGElement>('[data-hidden-agents]')
  if (!hidden) return marker?.remove()
  const names = hidden.names.join(', ')
  if (!marker) {
    marker = element('g', { 'data-hidden-agents': '', role: 'img' })
    marker.append(
      element('title'),
      element('circle', { r: '15', class: 'fill-muted stroke-current', 'stroke-width': '1.5' }),
      element('text', {
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        class: 'fill-foreground text-xs font-semibold',
      })
    )
    group.append(marker)
  }
  const label = `${hidden.names.length} more: ${names}`
  if (marker.getAttribute('aria-label') === label) return
  marker.setAttribute('aria-label', label)
  marker.setAttribute('transform', `translate(${hidden.at.x - origin.x} ${hidden.at.y - origin.y})`)
  marker.querySelector('title')!.textContent = names
  marker.querySelector('text')!.textContent = `+${hidden.names.length}`
}

function showName(agent: SVGGElement, shown: boolean) {
  const name = agent.querySelector('[data-label]')
  if (shown) name?.removeAttribute('display')
  else name?.setAttribute('display', 'none')
}

/** Moves a handle to its placement; only a changed placement touches the DOM. */
function placeSceneHandle(handle: SceneMapHandle, placement: ScenePlacement | undefined) {
  const group = handle.group
  if (!group) return
  const key = !placement
    ? 'hidden'
    : placement.kind === 'area'
      ? `a:${placement.rect.x},${placement.rect.y},${placement.rect.width},${placement.rect.height},${placement.overflow}`
      : `p:${placement.at.x.toFixed(1)},${placement.at.y.toFixed(1)}`
  if (handle.placementKey === key) return
  handle.placementKey = key
  if (!placement) {
    group.setAttribute('display', 'none')
    return
  }
  group.removeAttribute('display')
  if (placement.kind === 'area') {
    group.setAttribute('transform', `translate(${placement.rect.x} ${placement.rect.y})`)
    const rect = group.querySelector('[data-area]')
    rect?.setAttribute('width', String(placement.rect.width))
    rect?.setAttribute('height', String(placement.rect.height))
    const overflow = group.querySelector('[data-overflow]')
    if (overflow) {
      overflow.setAttribute('x', String(placement.rect.width - 12))
      overflow.textContent = placement.overflow > 0 ? `+${placement.overflow} live` : ''
    }
    return
  }
  group.setAttribute('transform', `translate(${placement.at.x} ${placement.at.y})`)
}

/** Places every live handle after a registry apply. */
export function placeSceneHandles(
  entities: readonly SceneEntity[],
  get: (id: SceneEntity['id']) => SceneMapHandle | undefined,
  layout: SceneMapLayout
) {
  const counted = new Set([...layout.hiddenAgents.values()].map(({ at }) => at))
  for (const entity of entities) {
    const handle = get(entity.id)
    if (!handle) continue
    const placement = layout.placements.get(entity.id)
    // A counted agent stands at its area's count, which is drawn in its place.
    const hidden = placement?.kind === 'point' && counted.has(placement.at)
    placeSceneHandle(handle, hidden ? undefined : placement)
    if (handle.group && placement?.kind === 'point' && entity.detail.kind === 'agent')
      showName(handle.group, !layout.crowded.has(placement.areaId))
    if (handle.group && placement?.kind === 'area')
      countHiddenAgents(handle.group, placement.rect, layout.hiddenAgents.get(entity.id))
  }
}
