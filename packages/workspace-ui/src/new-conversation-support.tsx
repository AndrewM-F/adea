// Render and projection support for New conversation. Large workspaces have hundreds of Agents,
// coworkers, projects and models; unchanged refreshes must reuse projections, lookups are indexed
// once, and menu search folds each label once instead of on every keystroke.
import type { ApiModelChoice } from '@adea-ai/api-client/model-connections'
import type {
  AgentSummary,
  ArtifactSummary,
  ProjectSummary,
  WorkspaceMemberSummary,
} from '@adea-ai/types'
import { Search as LucideSearch } from '@lucide/solid'
import type { JSX } from '@solidjs/web'
import {
  createMemo,
  createSignal,
  createUniqueId,
  flush,
  onCleanup,
  onSettled,
  Show,
  untrack,
  type Accessor,
} from 'solid-js'
import { useMenuSearchHost } from '@adea-ai/ui/components/ui/dropdown-menu'
import { Input } from '@adea-ai/ui/components/ui/input'
import { foldSearchText, showsOptionSearch } from '@adea-ai/ui/lib/text'

import { sameAgentSummary } from './agent-roster-model'
import { describeHumans, audienceChoices } from './group-audience-model'
import type { SelectableModel } from './lead-model-state'
import {
  newConversationAgents,
  newConversationGroupAgents,
  newConversationProjects,
} from './new-conversation-model'

export const EMPTY_AGENTS: readonly AgentSummary[] = Object.freeze([])
export const EMPTY_MEMBERS: readonly WorkspaceMemberSummary[] = Object.freeze([])
const EMPTY_PROJECTS: readonly ProjectSummary[] = Object.freeze([])
export const EMPTY_STRINGS: readonly string[] = Object.freeze([])
export const EMPTY_ARTIFACTS: ReadonlyMap<string, ArtifactSummary> = new Map()

export type PersonRow = Readonly<{ id: string; name: string; roleSummary: string }>
export const EMPTY_PEOPLE: readonly PersonRow[] = Object.freeze([])

/** Whether two lists hold the same entries by identity, in the same order. */
export function sameItemList<T>(
  left: readonly T[] | undefined,
  right: readonly T[] | undefined
): boolean {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) return false
  return true
}

export type AgentDirectory = Readonly<{
  /** The input snapshot the projection was built from. */
  agents: readonly AgentSummary[]
  /** Active Agents, workspace lead first, in catalog order. */
  choices: readonly AgentSummary[]
  /** First active Agent for an id, matching `find` over `choices`. */
  choiceById: ReadonlyMap<string, AgentSummary>
  /** Every listed Agent by id, matching `new Map(agents.map(...))` (last duplicates win). */
  directory: ReadonlyMap<string, AgentSummary>
}>

/**
 * Projects active Agents and their id lookups together. A refresh that returns the same Agents
 * (even as new objects) keeps the previous projection, so choices, the welcome message and every
 * keyed menu row keep their identity and DOM.
 */
export function projectAgentDirectory(
  previous: AgentDirectory | undefined,
  agents: readonly AgentSummary[]
): AgentDirectory {
  if (previous && previous.agents === agents) return previous
  if (previous && previous.agents.length === agents.length) {
    let same = true
    for (let index = 0; index < agents.length; index += 1) {
      if (!sameAgentSummary(previous.agents[index]!, agents[index]!)) {
        same = false
        break
      }
    }
    if (same) return previous
  }
  const choices = newConversationAgents(agents)
  const choiceById = new Map<string, AgentSummary>()
  for (const agent of choices) if (!choiceById.has(agent.id)) choiceById.set(agent.id, agent)
  const directory = new Map<string, AgentSummary>()
  for (const agent of agents) directory.set(agent.id, agent)
  return { agents, choices, choiceById, directory }
}

export type GroupAudienceProjection = Readonly<{
  choices: readonly AgentSummary[]
  currentUserId: string | undefined
  eligible: readonly AgentSummary[]
  eligibleSet: ReadonlySet<AgentSummary>
  groupsByFirstId: Map<string, readonly AgentSummary[]>
}>

/** Which active Agents can be in a group, indexed once per agent list and current user. */
export function projectGroupAudience(
  previous: GroupAudienceProjection | undefined,
  choices: readonly AgentSummary[],
  currentUserId: string | undefined
): GroupAudienceProjection {
  if (previous && previous.choices === choices && previous.currentUserId === currentUserId)
    return previous
  const eligible = newConversationGroupAgents(choices, currentUserId)
  return {
    choices,
    currentUserId,
    eligible,
    eligibleSet: new Set(eligible),
    groupsByFirstId: new Map(),
  }
}

/** Every group-eligible Agent except the lead of this conversation, in choices order. */
export function groupChoicesExcluding(
  audience: GroupAudienceProjection,
  first: AgentSummary
): readonly AgentSummary[] {
  const cached = audience.groupsByFirstId.get(first.id)
  if (cached) return cached
  const eligible = audience.eligible
  let list: AgentSummary[] | undefined
  for (let index = 0; index < eligible.length; index += 1) {
    const agent = eligible[index]!
    if (agent.id === first.id) continue
    if (!list) list = []
    list.push(agent)
  }
  const result: readonly AgentSummary[] = list ?? EMPTY_AGENTS
  audience.groupsByFirstId.set(first.id, result)
  return result
}

export type MemberPeopleProjection = Readonly<{
  members: readonly WorkspaceMemberSummary[]
  currentUserId: string | undefined
  people: readonly PersonRow[]
}>

function sameMember(previous: WorkspaceMemberSummary, next: WorkspaceMemberSummary): boolean {
  return (
    previous === next ||
    (previous.userId === next.userId &&
      previous.displayName === next.displayName &&
      previous.role === next.role)
  )
}

function sameMembers(
  previous: readonly WorkspaceMemberSummary[],
  next: readonly WorkspaceMemberSummary[]
): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1)
    if (!sameMember(previous[index]!, next[index]!)) return false
  return true
}

/** Labels and roles for the workspace's people, reused while the member list is unchanged. */
export function projectMemberPeople(
  previous: MemberPeopleProjection | undefined,
  members: readonly WorkspaceMemberSummary[],
  currentUserId: string | undefined
): MemberPeopleProjection {
  if (
    previous &&
    previous.currentUserId === currentUserId &&
    sameMembers(previous.members, members)
  )
    return previous
  const { humans } = audienceChoices({
    agents: [],
    excludeUserId: currentUserId,
    members,
    workspaces: [],
  })
  const described = describeHumans(humans)
  const people: PersonRow[] = described.map(({ choice, detail, label }) => ({
    id: choice.userId,
    name: label,
    roleSummary: detail,
  }))
  return { members, currentUserId, people: people.length ? people : EMPTY_PEOPLE }
}

/** Keeps a cache across reactive recomputations (such as switching the lead Agent). */
export function createMemberPeopleCache(): Readonly<{
  read: (
    members: readonly WorkspaceMemberSummary[],
    currentUserId: string | undefined
  ) => readonly PersonRow[]
}> {
  let previous: MemberPeopleProjection | undefined
  return {
    read(members, currentUserId) {
      previous = projectMemberPeople(previous, members, currentUserId)
      return previous.people
    },
  }
}

export type ProjectDirectory = Readonly<{
  /** False for a local workspace, whose topics stay outside projects. */
  local: boolean
  projects: readonly ProjectSummary[]
  choices: readonly ProjectSummary[]
  byId: ReadonlyMap<string, ProjectSummary>
}>

export const EMPTY_PROJECT_DIRECTORY: ProjectDirectory = Object.freeze({
  local: true,
  projects: EMPTY_PROJECTS,
  choices: EMPTY_PROJECTS,
  byId: new Map(),
})

function sameProject(previous: ProjectSummary, next: ProjectSummary): boolean {
  return (
    previous === next ||
    (previous.id === next.id &&
      previous.name === next.name &&
      previous.lifecycleState === next.lifecycleState &&
      previous.sortOrder === next.sortOrder &&
      previous.workspaceId === next.workspaceId)
  )
}

function sameProjects(
  previous: readonly ProjectSummary[],
  next: readonly ProjectSummary[]
): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1)
    if (!sameProject(previous[index]!, next[index]!)) return false
  return true
}

/** Active projects in project order, with an id lookup, reused across unchanged refreshes. */
export function projectProjectDirectory(
  previous: ProjectDirectory | undefined,
  projects: readonly ProjectSummary[]
): ProjectDirectory {
  if (previous && !previous.local && sameProjects(previous.projects, projects)) return previous
  const choices = newConversationProjects(projects)
  const byId = new Map<string, ProjectSummary>()
  for (const project of choices) if (!byId.has(project.id)) byId.set(project.id, project)
  return { local: false, projects, choices, byId }
}

function sameThinkingLevels(
  previous: SelectableModel['thinkingLevels'],
  next: SelectableModel['thinkingLevels']
): boolean {
  if (previous === next) return true
  if (!previous || !next || previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1)
    if (previous[index] !== next[index]) return false
  return true
}

function sameCostLatency(
  previous: SelectableModel['costLatency'],
  next: SelectableModel['costLatency']
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  return (
    previous.priceMicrosPerMillionTokens === next.priceMicrosPerMillionTokens &&
    previous.latencyMs === next.latencyMs &&
    previous.latencySource === next.latencySource &&
    previous.qualityTier === next.qualityTier
  )
}

function sameSelectableModel(previous: SelectableModel, next: SelectableModel): boolean {
  return (
    previous === next ||
    (previous.choice.connectionRef === next.choice.connectionRef &&
      previous.choice.providerModel === next.choice.providerModel &&
      previous.provider === next.provider &&
      previous.accountRef === next.accountRef &&
      previous.authKind === next.authKind &&
      previous.fundingSource === next.fundingSource &&
      sameCostLatency(previous.costLatency, next.costLatency) &&
      sameThinkingLevels(previous.thinkingLevels, next.thinkingLevels))
  )
}

/** Reuses the previous validated model projection when every model is unchanged. */
export function reconcileSelectableModels(
  previous: readonly SelectableModel[] | undefined,
  next: readonly SelectableModel[]
): readonly SelectableModel[] {
  if (previous && previous.length === next.length) {
    let same = true
    for (let index = 0; index < next.length; index += 1) {
      if (!sameSelectableModel(previous[index]!, next[index]!)) {
        same = false
        break
      }
    }
    if (same) return previous
  }
  return next
}

export function selectableModelKey(choice: ApiModelChoice): string {
  return `${choice.connectionRef}\u0000${choice.providerModel}`
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * A picked choice whose exact connection+model is no longer ready: the same model on the
 * provider's one replacement connection when it is paid the same way, as `pickedModel` reads it.
 */
export function pickedModelFallback(
  models: readonly SelectableModel[],
  connections: unknown,
  choice: ApiModelChoice
): SelectableModel | null {
  const listed = record(connections)?.connections
  const old = (Array.isArray(listed) ? listed : [])
    .map(record)
    .find((entry) => entry?.connectionRef === choice.connectionRef)
  if (old?.status !== 'revoked') return null
  let same: SelectableModel | undefined
  let count = 0
  for (const model of models) {
    if (
      model.choice.providerModel === choice.providerModel &&
      model.provider === old.provider &&
      model.fundingSource === old.fundingSource
    ) {
      if (count === 0) same = model
      count += 1
    }
  }
  return count === 1 ? same! : null
}

const ROWS = '[role^="menuitem"]:not([aria-disabled="true"])'

export type MenuSearchProps<T> = {
  /** Every entry, unfiltered: its length decides whether the menu has a field. */
  items: readonly T[]
  /** The text an entry is found by. */
  text: (item: T) => string
  /** Draws the entries that match, all of them until something is typed. */
  children: (shown: Accessor<readonly T[]>, searching: Accessor<boolean>) => JSX.Element
}

/**
 * The shared menu search, with each entry's folded label and the query folded once per change.
 * `matchesSearch` folds the label again for every entry (and the query again for every entry) on
 * each keystroke; a large Agent or Project menu would repeat hundreds of normalizations each time.
 * Focus, keyboard, clearing and accessibility follow the shared menu search exactly.
 */
export function CachedMenuSearch<T>(props: MenuSearchProps<T>) {
  const [query, setQuery] = createSignal('')
  const [active, setActive] = createSignal<string>()
  // Once shown the field stays: a live list that drops under the limit must not take focus away.
  const long = createMemo<boolean>(
    (shown) => shown === true || showsOptionSearch(props.items.length, undefined)
  )
  const searching = () => query().trim() !== ''
  const foldedLabels = new Map<string, string>()
  const foldLabel = (label: string): string => {
    let folded = foldedLabels.get(label)
    if (folded === undefined) {
      folded = foldSearchText(label)
      foldedLabels.set(label, folded)
    }
    return folded
  }
  const shown = createMemo(() => {
    const typed = query().trim()
    if (!typed) return props.items
    const needle = foldSearchText(typed)
    return props.items.filter(
      (item) => needle === '' || foldLabel(props.text(item)).includes(needle)
    )
  })
  const host = useMenuSearchHost()
  const listId = createUniqueId()
  let field: HTMLInputElement | undefined
  let list: HTMLDivElement | undefined
  let marked: Element | undefined

  const search = (value: string) => {
    const menu = host?.panel()
    // The menu keeps its width while its rows come and go.
    if (menu && !menu.style.minWidth) menu.style.minWidth = `${menu.offsetWidth}px`
    setQuery(value)
    setActive(undefined)
    flush()
    // The menu highlights the row that reports focus. Reporting it for the first match, without
    // moving focus, leaves the caret (and an input method) in the field.
    const first = menu && value.trim() !== '' && list?.querySelector(ROWS)
    if (!first) {
      // Back to nothing highlighted, as when the menu opened: the menu's own reset.
      menu?.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }))
      return
    }
    first.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    // A radio group draws its rows again as its list changes, and a row drawn again under the same
    // value is one the menu already counts as highlighted, so it goes unmarked.
    if (!first.hasAttribute('data-highlighted')) {
      first.setAttribute('data-highlighted', '')
      marked = first
    }
    first.scrollIntoView?.({ block: 'nearest' })
  }

  // Matches can shrink the menu from under a resting pointer; the match stays highlighted.
  const keepMatch = (event: PointerEvent) => {
    if (untrack(searching)) event.stopImmediatePropagation()
  }

  const bind = (input: HTMLInputElement) => {
    field = input
    // ui-sdk's menu takes keys only from an element whose nearest `role="menu"` is its panel. The
    // field sits beside the rows, so it answers that one question with the panel.
    const closest = input.closest.bind(input)
    input.closest = ((selector: string) =>
      (selector === '[role="menu"]' && host?.panel()) || closest(selector)) as Element['closest']
    input.addEventListener('keydown', (event) => {
      const editing = event.isComposing || input.value !== ''
      if (event.key === 'Escape' && input.value !== '' && !event.isComposing) {
        // The first Escape empties the field, the next one closes the menu.
        event.preventDefault()
        search('')
      } else if (
        !event.isComposing &&
        !(event.key.length === 1 && !event.ctrlKey && !event.metaKey) &&
        !(editing && /^(Home|End|ArrowLeft|ArrowRight)$/.test(event.key))
      )
        return
      // Text is the field's: the menu would jump to a row by letter or run one on Space.
      event.stopPropagation()
    })
  }

  const none = () => searching() && shown().length === 0
  const view = () => {
    onSettled(() => {
      const menu = host?.panel()
      if (!menu) return undefined
      // The menu moves focus to the row it highlights; the field takes it back, so typing
      // carries on after an arrow key or a pointer over the rows.
      const keepFocus = (event: FocusEvent) => {
        const target = event.target as HTMLElement
        if (target === field || target.closest('[data-menu-panel]') !== menu) return
        if (marked !== target) marked?.removeAttribute('data-highlighted')
        marked = undefined
        setActive(target === menu ? undefined : target.id)
        field?.focus({ preventScroll: true })
      }
      menu.addEventListener('focusin', keepFocus)
      menu.addEventListener('pointerleave', keepMatch, true)
      if (menu.contains(document.activeElement)) field?.focus({ preventScroll: true })
      return () => {
        menu.removeEventListener('focusin', keepFocus)
        menu.removeEventListener('pointerleave', keepMatch, true)
      }
    })
    return (
      <>
        <div
          data-slot="menu-search"
          class="sticky -top-1 z-10 -mx-1 -mt-1 mb-1 flex h-8 shrink-0 items-center gap-2 border-b border-border bg-popover px-3"
        >
          <LucideSearch class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {/* The shared input control supplies the design system's interactive primitive. */}
          <Input
            ref={bind}
            role="searchbox"
            data-slot="menu-search-input"
            class="h-full min-w-0 flex-1"
            aria-label="Search"
            aria-autocomplete="list"
            aria-controls={host ? host.rowsId : listId}
            aria-activedescendant={active()}
            autocomplete="off"
            spellcheck={false}
            placeholder="Search"
            value={query()}
            onInput={(event) => search(event.currentTarget.value)}
          />
        </div>
        <p role="status" class="sr-only">
          {none() ? 'No matches' : ''}
        </p>
        <Show when={none()}>
          <p
            data-slot="menu-search-empty"
            aria-hidden="true"
            class="px-3 py-4 text-center text-sm text-muted-foreground"
          >
            No matches
          </p>
        </Show>
      </>
    )
  }
  if (host) {
    host.setField({ shown: long, view })
    onCleanup(() => host.setField(undefined))
  }

  return (
    <>
      <Show when={!host && long()}>{(_long) => view()}</Show>
      <div
        ref={(element: HTMLDivElement) => (list = element)}
        id={listId}
        role="presentation"
        hidden={none()}
      >
        {untrack(() => props.children(shown, searching))}
      </div>
    </>
  )
}
