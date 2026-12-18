/**
 * Component trees: how an app redraws a piece of ADEA's own views (a slot such as `kanban.card`)
 * without running code there. The app hands ADEA plain data, a small tree of catalog components
 * whose words come from the slot's fields, and ADEA draws it with its own components in its own
 * page. So a downloaded app, which otherwise runs only in its sandboxed frame, can change how
 * ADEA's views look but never reads more than the fields it names or acts beyond the actions the
 * slot offers.
 *
 * The tree is checked once, when the app registers: a node type outside the catalog, an unknown
 * field or action, or a tree past the caps is refused, and the slot keeps ADEA's own drawing.
 */

/** The slots an app can fill with a component tree. */
export type ComponentSlot = 'kanban.card'

/** The fields a slot's tree can show, by slot. */
export const SLOT_FIELDS = Object.freeze({
  'kanban.card': Object.freeze([
    'title',
    'objective',
    'priority',
    'kind',
    'project',
    'assignee',
    'state',
  ] as const),
}) satisfies Readonly<Record<ComponentSlot, readonly string[]>>

/** The actions a slot's buttons can take, by slot. ADEA decides when each one applies. */
export const SLOT_ACTIONS = Object.freeze({
  'kanban.card': Object.freeze(['open', 'start'] as const),
}) satisfies Readonly<Record<ComponentSlot, readonly string[]>>

export type KanbanCardField = (typeof SLOT_FIELDS)['kanban.card'][number]
export type KanbanCardAction = (typeof SLOT_ACTIONS)['kanban.card'][number]

/** Words for a node: fixed text, or a field of the thing the slot shows. */
export type ComponentValue = string | Readonly<{ field: KanbanCardField }>

type Shown = Readonly<{
  /** Draw the node only when this field has a value. */
  when?: KanbanCardField
}>

export type ComponentNode =
  | (Shown &
      Readonly<{
        type: 'stack'
        direction?: 'row' | 'column'
        gap?: 1 | 2 | 3
        align?: 'start' | 'center' | 'end' | 'between'
        children: readonly ComponentNode[]
      }>)
  /** The card's title: the button that opens it. A `kanban.card` tree has exactly one. */
  | Readonly<{ type: 'title' }>
  | (Shown &
      Readonly<{
        type: 'text'
        value: ComponentValue
        variant?: 'body' | 'caption' | 'label' | 'code'
        tone?: 'inherit' | 'muted'
        /** Clamp to this many lines. */
        lines?: 1 | 2 | 3
      }>)
  | (Shown &
      Readonly<{
        type: 'badge'
        value: ComponentValue
        /** `priority` and `kind` badges take ADEA's own colour and icon for the value. */
        variant?: 'subtle' | 'outline' | 'secondary'
      }>)
  | (Shown & Readonly<{ type: 'avatar'; value: ComponentValue }>)
  | (Shown & Readonly<{ type: 'button'; action: KanbanCardAction; label: string }>)
  | Readonly<{ type: 'divider' }>

/** The most nodes a tree can have, how deep it can nest and the longest text it can hold. */
export const COMPONENT_TREE_LIMITS = Object.freeze({ nodes: 64, depth: 6, text: 120 })

export class ComponentTreeError extends Error {}

/**
 * Checks a tree an app gave for `slot` and returns a frozen copy with only the keys ADEA reads.
 * Throws `ComponentTreeError` on anything else.
 */
export function checkComponentTree(slot: ComponentSlot, value: unknown): ComponentNode {
  const fields: readonly string[] = SLOT_FIELDS[slot]
  const actions: readonly string[] = SLOT_ACTIONS[slot]
  let nodes = 0
  let titles = 0
  const fail = (message: string): never => {
    throw new ComponentTreeError(`${slot}: ${message}`)
  }
  const text = (raw: unknown, key: string): string => {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > COMPONENT_TREE_LIMITS.text)
      fail(`${key} must be 1-${COMPONENT_TREE_LIMITS.text} characters`)
    return raw as string
  }
  const field = (raw: unknown, key: string): KanbanCardField => {
    if (typeof raw !== 'string' || !fields.includes(raw)) fail(`${key} is not a field of ${slot}`)
    return raw as KanbanCardField
  }
  const pick = <T extends string | number>(
    raw: unknown,
    allowed: readonly T[],
    key: string
  ): T | undefined => {
    if (raw === undefined) return undefined
    if (!allowed.includes(raw as T)) fail(`invalid ${key}`)
    return raw as T
  }
  const valueOf = (raw: unknown): ComponentValue => {
    if (typeof raw === 'string') return text(raw, 'value')
    if (typeof raw === 'object' && raw !== null && Object.keys(raw).length === 1)
      return Object.freeze({ field: field((raw as { field?: unknown }).field, 'value.field') })
    return fail('value must be text or { field }')
  }
  const shown = (raw: Record<string, unknown>) =>
    raw.when === undefined ? {} : { when: field(raw.when, 'when') }
  const walk = (raw: unknown, depth: number): ComponentNode => {
    if (++nodes > COMPONENT_TREE_LIMITS.nodes)
      fail(`more than ${COMPONENT_TREE_LIMITS.nodes} nodes`)
    if (depth > COMPONENT_TREE_LIMITS.depth)
      fail(`nested deeper than ${COMPONENT_TREE_LIMITS.depth}`)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('not a node')
    const node = raw as Record<string, unknown>
    switch (node.type) {
      case 'stack': {
        if (!Array.isArray(node.children)) return fail('stack needs children')
        const direction = pick(node.direction, ['row', 'column'] as const, 'direction')
        const gap = pick(node.gap, [1, 2, 3] as const, 'gap')
        const align = pick(node.align, ['start', 'center', 'end', 'between'] as const, 'align')
        return Object.freeze({
          type: 'stack',
          ...shown(node),
          ...(direction ? { direction } : {}),
          ...(gap ? { gap } : {}),
          ...(align ? { align } : {}),
          children: Object.freeze(node.children.map((child) => walk(child, depth + 1))),
        })
      }
      case 'title':
        titles += 1
        return Object.freeze({ type: 'title' })
      case 'text': {
        const variant = pick(node.variant, ['body', 'caption', 'label', 'code'] as const, 'variant')
        const tone = pick(node.tone, ['inherit', 'muted'] as const, 'tone')
        const lines = pick(node.lines, [1, 2, 3] as const, 'lines')
        return Object.freeze({
          type: 'text',
          ...shown(node),
          value: valueOf(node.value),
          ...(variant ? { variant } : {}),
          ...(tone ? { tone } : {}),
          ...(lines ? { lines } : {}),
        })
      }
      case 'badge': {
        const variant = pick(node.variant, ['subtle', 'outline', 'secondary'] as const, 'variant')
        return Object.freeze({
          type: 'badge',
          ...shown(node),
          value: valueOf(node.value),
          ...(variant ? { variant } : {}),
        })
      }
      case 'avatar':
        return Object.freeze({ type: 'avatar', ...shown(node), value: valueOf(node.value) })
      case 'button': {
        if (typeof node.action !== 'string' || !actions.includes(node.action))
          return fail(`button action must be one of ${actions.join(', ')}`)
        return Object.freeze({
          type: 'button',
          ...shown(node),
          action: node.action as KanbanCardAction,
          label: text(node.label, 'label'),
        })
      }
      case 'divider':
        return Object.freeze({ type: 'divider' })
      default:
        return fail(`unknown node type ${String(node.type)}`)
    }
  }
  const tree = walk(value, 1)
  if (slot === 'kanban.card' && titles !== 1) fail('needs exactly one title node')
  return tree
}

/** What an app fills: each slot's component tree. */
export type AppSlots = Readonly<Partial<Record<ComponentSlot, ComponentNode>>>

/** Checks every slot an app gave; throws on the first wrong one. */
export function checkAppSlots(value: unknown): AppSlots {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new ComponentTreeError('slots must be an object')
  const out: Partial<Record<ComponentSlot, ComponentNode>> = {}
  for (const [slot, tree] of Object.entries(value)) {
    if (!Object.hasOwn(SLOT_FIELDS, slot)) throw new ComponentTreeError(`unknown slot ${slot}`)
    out[slot as ComponentSlot] = checkComponentTree(slot as ComponentSlot, tree)
  }
  return Object.freeze(out)
}
