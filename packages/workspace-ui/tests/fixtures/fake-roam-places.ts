// A small Roam for the place settings: the same shapes and rules the real one showed (settings come
// from the nearest place that has them, a project always has its own defaults, a place's own tools
// start equal to those above), kept in memory and live to every watcher.
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamPlace,
  RoamPlaceDefaults,
  RoamPlaceOps,
  RoamPlaceSetting,
  RoamToolSetName,
} from '@adea-ai/types/roam/places'
import type { RoamFilesOps } from '@adea-ai/types/roam/files'
import type { RoamPreferenceOps } from '@adea-ai/types/roam/preferences'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'

type Role = RoamPlace['role']
type Node = {
  id: string
  name: string
  kind: string
  parent: string | null
  role: Role | null
  inherits: boolean
  archived: boolean
  off: Set<string>
  tools: Map<RoamToolSetName, Map<string, boolean>>
  defaults?: { shared: boolean; folder: string; model: RoamPlaceDefaults['value']['model'] }
}

const SETS: Readonly<Record<RoamToolSetName, readonly string[]>> = {
  coding: ['read', 'write', 'edit', 'bash', 'manage'],
  context: ['search', 'read', 'handoff', 'manage'],
  subagents: ['subagents', 'manage'],
}
const KINDS: Readonly<Record<RoamToolSetName, string>> = {
  coding: 'pi.tools.coding',
  context: 'pi.context.tools',
  subagents: 'pi.subagents.tools',
}
const SETTINGS = [
  ['skills', 'pi.prompt.skills', 'Skills'],
  ['agents-files', 'pi.prompt.agents-files', 'AGENTS.md files'],
  ['mcp', 'pi.mcp.files', 'mcp.json'],
  ['terminals', 'pi.terminals.tools', 'Terminal tools'],
] as const

export function fakeRoamPlaces(roles: Partial<Record<string, Role | null>> = {}) {
  const nodes = new Map<string, Node>()
  const pins = new Set<string>()
  const calls: { op: string; input: unknown }[] = []
  const state: { refuse?: RoamError } = {}
  const watchers = new Set<() => void>()
  const add = (id: string, name: string, kind: string, parent: string | null, folder?: string) =>
    nodes.set(id, {
      id,
      name,
      kind,
      parent,
      role: roles[id] === undefined ? 'admin' : roles[id],
      inherits: true,
      archived: false,
      off: new Set(),
      tools: new Map(),
      ...(folder ? { defaults: { shared: true, folder, model: null } } : {}),
    })
  add('root', 'Root', 'pi.things.pi', null)
  add('web', 'Website', 'pi.coding.project', 'root', '/work/website')
  add('shop', 'Shop', 'pi.coding.project', 'web', '/work/website/shop')
  add('docs', 'Handbook', 'pi.coding.project', 'root', '/work/handbook')
  add('chat', 'Fix the checkout', 'pi.sessions.session', 'shop')
  const root = nodes.get('root')!
  for (const [set, names] of Object.entries(SETS))
    root.tools.set(set as RoamToolSetName, new Map(names.map((name) => [name, true])))

  const at = (id: string) => {
    const node = nodes.get(id)
    if (!node || node.role === null || node.archived) throw new RoamError('not_found')
    return node
  }
  const chain = (node: Node): Node[] => {
    const above = node.parent === null ? undefined : nodes.get(node.parent)
    return above ? [node, ...chain(above)] : [node]
  }
  const edits = (node: Node) => node.role === 'admin' || node.role === 'editor'
  const origin = (node: Node, self: Node) =>
    node === self || node.role === null ? null : { id: node.id, name: node.name }
  const places = () =>
    [...nodes.values()].flatMap((node) =>
      node.role === null || node.archived
        ? []
        : [
            {
              id: node.id,
              name: node.name,
              kind: node.kind,
              role: node.role,
              parent:
                chain(node)
                  .slice(1)
                  .find((each) => each.role !== null)?.id ?? null,
            },
          ]
    )

  const read = {
    'places.watch': () => ({ kind: 'places', places: places() }),
    'places.settings': ({ place }: { place: string }) => {
      const node = nodes.get(place)
      if (!node || node.role === null || node.archived) return { kind: 'unavailable' }
      const can = edits(node)
      const own = chain(node).find((each) => each.defaults)
      const settings: RoamPlaceSetting[] = SETTINGS.map(([thing, kind, name]) => ({
        thing,
        kind,
        name,
        source: node === root ? 'here' : 'above',
        from: origin(root, node),
        state: chain(node).some((each) => each.off.has(thing)) ? 'off' : 'applies',
        locked: thing === 'mcp',
        can: { remove: false, switch: can && node !== root },
      }))
      return {
        kind: 'settings',
        place: {
          id: node.id,
          name: node.name,
          kind: node.kind,
          private: false,
          inherits: node.inherits,
          opensWith: null,
        },
        can: {
          rename: can,
          switch: can,
          share: can,
          archive: can && node !== root,
          move: can && node !== root,
          project: can,
        },
        defaults: own?.defaults
          ? {
              thing: `defaults-${own.id}`,
              source: own === node ? 'here' : 'above',
              from: origin(own, node),
              value: {
                model: own.defaults.model,
                location: {
                  kind: 'folder',
                  location: { machine: 'this', folder: own.defaults.folder },
                },
                shared: own.defaults.shared,
                opensWith: null,
              },
              can: { edit: own === node && can },
            }
          : null,
        settings,
      }
    },
    'placeTools.watch': ({ place }: { place: string }) => {
      const node = nodes.get(place)
      if (!node || node.role === null || node.archived) return { kind: 'unavailable' }
      return {
        kind: 'tools',
        sets: (Object.keys(SETS) as RoamToolSetName[]).map((set) => {
          const owner = chain(node).find((each) => each.tools.has(set))!
          return {
            set,
            thing: `${KINDS[set]}@${owner.id}`,
            source: owner === node ? 'here' : 'above',
            from: origin(owner, node),
            tools: [...owner.tools.get(set)!].map(([name, on]) => ({ name, on })),
            can: {
              edit: owner === node && edits(node),
              override: owner !== node && edits(node),
              reset: owner === node && node !== root && edits(node),
            },
          }
        }),
      }
    },
    'spend.watch': () => ({ state: 'open', spentUsd: 0, capUsd: 50, unpricedTokens: 0 }),
    'preferences.pins': () => ({
      kind: 'pins',
      person: 'me',
      more: false,
      sessions: [...pins].map((id) => ({ id, name: at(id).name, touchedAt: 1, attention: 'none' })),
    }),
  } as const

  const write: Record<string, (input: any) => unknown> = {
    'places.rename': ({ place, name }) => void (at(place).name = name),
    'places.setInherits': ({ place, inherits }) => void (at(place).inherits = inherits),
    'places.switchSetting': ({ place, thing, on }) =>
      void (on ? at(place).off.delete(thing) : at(place).off.add(thing)),
    'places.removeSetting': ({ place, thing }) => {
      const set = (Object.keys(KINDS) as RoamToolSetName[]).find(
        (each) => `${KINDS[each]}@${place}` === thing
      )
      if (!set) throw new RoamError('refused', 'setAbove')
      at(place).tools.delete(set)
    },
    'places.setDefaults': ({ place, change }) => {
      const { defaults } = at(place)
      if (!defaults) throw new RoamError('refused', 'setAbove')
      if (change.shared !== undefined) defaults.shared = change.shared
      if (change.model !== undefined) defaults.model = change.model
      if (change.location) defaults.folder = change.location.location.folder
    },
    'places.archive': ({ place }) => void (at(place).archived = true),
    'places.restore': ({ place }) => void (nodes.get(place)!.archived = false),
    'places.archived': ({ under }) => ({
      more: false,
      places: [...nodes.values()]
        .filter((node) => node.archived && node.parent === under)
        .map(({ id, name, kind }) => ({ id, name, kind })),
    }),
    'places.movePreview': () => ({
      settings: ['Release skill'],
      otherSettings: 1,
      people: ['Sam'],
      otherPeople: 0,
      sessionsAffected: 2,
    }),
    'places.move': ({ place, to }) => void (at(place).parent = to),
    'places.makeProject': ({ under, name, folder }) => {
      add('made', name, 'pi.coding.project', under, folder)
      return { place: 'made' }
    },
    'placeTools.override': ({ place, set }: { place: string; set: RoamToolSetName }) => {
      const node = at(place)
      const owner = chain(node).find((each) => each.tools.has(set))!
      node.tools.set(set, new Map(owner.tools.get(set)))
    },
    'placeTools.switch': ({ place, set, tool, on }) => {
      if (tool === 'manage' && on) throw new RoamError('refused', 'manageStaysOff')
      at(place).tools.get(set)!.set(tool, on)
    },
    'sessions.models': () => ({
      complete: true,
      providers: [
        {
          id: 'p1',
          name: 'Example AI',
          available: true,
          models: [{ id: 'large', name: 'Example Large', reasoning: true, contextWindow: 200_000 }],
        },
      ],
    }),
    'sessions.machines': () => ({ machines: [] }),
    'preferences.pin': ({ session, pinned }) =>
      void (pinned ? pins.add(session) : pins.delete(session)),
  }

  const changed = () => {
    for (const watcher of watchers) watcher()
  }
  const roam = {
    async call(op: string, input: unknown) {
      calls.push({ op, input })
      await Promise.resolve()
      if (state.refuse) throw state.refuse
      const result = write[op]!(input)
      if (op !== 'places.archived' && op !== 'places.movePreview' && !op.startsWith('sessions.'))
        changed()
      return result
    },
    watch(
      op: keyof typeof read,
      input: any,
      handlers: { onEvent(event: unknown): void; onEnd?(error?: RoamError): void }
    ) {
      // The page's other sections, such as MCP servers, watch what this Roam does not have.
      if (!read[op]) {
        queueMicrotask(() => handlers.onEnd?.(new RoamError('unsupported')))
        return () => {}
      }
      const send = () => handlers.onEvent(read[op](input))
      watchers.add(send)
      queueMicrotask(send)
      return () => void watchers.delete(send)
    },
  } as unknown as RoamConnection<
    RoamPlaceOps & RoamPreferenceOps & RoamSessionOps & RoamFilesOps & RoamSpendOps
  >
  return { roam, nodes, pins, calls, state, changed }
}
