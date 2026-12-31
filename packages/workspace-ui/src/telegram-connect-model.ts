import type {
  MessagingConnection,
  MessagingConnections,
  MessagingProvider,
} from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

/** One Agent picker choice. Kept by identity across equal refreshes so `<NativeSelect>` keeps its options. */
export type AgentChoiceOption = Readonly<{ value: string; label: string }>

export type AgentChoicesProjection = Readonly<{
  options: readonly AgentChoiceOption[]
  names: ReadonlyMap<string, string>
}>

/**
 * Projects the Agent list into picker options and the id-to-name index in one pass. A refreshed
 * list with the same ids and names keeps the previous options and array identity: NativeSelect
 * rebuilds its native `<option>` elements whenever option objects are replaced.
 */
export function projectAgentChoices(
  agents: readonly AgentSummary[],
  previous?: AgentChoicesProjection
): AgentChoicesProjection {
  const count = agents.length
  if (previous && previous.options.length === count) {
    let same = true
    for (let index = 0; index < count; index++) {
      const agent = agents[index]!
      const option = previous.options[index]!
      if (option.value !== agent.id || option.label !== agent.name) {
        same = false
        break
      }
    }
    if (same) return previous
  }
  const options: AgentChoiceOption[] = []
  const names = new Map<string, string>()
  for (let index = 0; index < count; index++) {
    const agent = agents[index]!
    const previousOption = previous?.options[index]
    const option =
      previousOption && previousOption.value === agent.id && previousOption.label === agent.name
        ? previousOption
        : { value: agent.id, label: agent.name }
    options.push(option)
    // `find` resolved duplicate ids to the first Agent; keep that choice.
    if (!names.has(agent.id)) names.set(agent.id, agent.name)
  }
  return { options, names }
}

/** Whether two connection rows show the same fields. */
export function sameMessagingConnection(
  previous: MessagingConnection,
  next: MessagingConnection
): boolean {
  if (previous === next) return true
  return (
    previous.id === next.id &&
    previous.provider === next.provider &&
    previous.username === next.username &&
    previous.team === next.team &&
    previous.read === next.read &&
    previous.post === next.post &&
    previous.paired === next.paired &&
    previous.provedAt === next.provedAt &&
    previous.activity === next.activity
  )
}

function sameAvailable(
  previous: MessagingConnections['available'],
  next: MessagingConnections['available']
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  return (
    previous.telegram === next.telegram &&
    previous.slack === next.slack &&
    previous.discord === next.discord
  )
}

function sameUnsupported(
  previous: MessagingConnections['unsupported'],
  next: MessagingConnections['unsupported']
): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index++) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

/** What one provider's rows show, plus whether an unpaired row has run out. */
export type MessagingConnectionsView = Readonly<{
  rows: readonly MessagingConnection[]
  ranOut: boolean
}>

/**
 * Filters the current provider's connection rows and records whether any unpaired row expired in
 * one pass. A state change that leaves this provider's rows identical keeps the previous view, so
 * keyed rows do not reproject.
 */
export function projectMessagingConnections(
  connections: MessagingConnections,
  provider: MessagingProvider,
  previous?: MessagingConnectionsView
): MessagingConnectionsView {
  const bindings = connections.bindings
  const rows: MessagingConnection[] = []
  let ranOut = false
  for (let index = 0; index < bindings.length; index++) {
    const row = bindings[index]!
    if (row.provider !== provider) continue
    rows.push(row)
    if (!ranOut && !row.paired && row.activity === 'expired') ranOut = true
  }
  if (previous && previous.ranOut === ranOut && previous.rows.length === rows.length) {
    let same = true
    for (let index = 0; index < rows.length; index++) {
      if (previous.rows[index] !== rows[index]) {
        same = false
        break
      }
    }
    if (same) return previous
  }
  return { rows, ranOut }
}

export type MessagingConnectionsRefresh = Readonly<{
  connections: MessagingConnections
  changed: boolean
  ranOut: boolean
  wasRanOut: boolean
}>

/**
 * Reconciles a polled snapshot with the one already shown. An unchanged snapshot keeps the
 * previous state object with no serialization or copies; a changed one reuses every unchanged row
 * object so keyed rows and focus survive, while still reporting whether this provider's unpaired
 * row just ran out.
 */
export function refreshMessagingConnections(
  previous: MessagingConnections | undefined,
  next: MessagingConnections,
  provider: MessagingProvider
): MessagingConnectionsRefresh {
  if (!previous) {
    let ranOut = false
    const bindings = next.bindings
    for (let index = 0; index < bindings.length; index++) {
      const row = bindings[index]!
      if (row.provider === provider && !row.paired && row.activity === 'expired') {
        ranOut = true
        break
      }
    }
    return { connections: next, changed: true, ranOut, wasRanOut: false }
  }

  const previousBindings = previous.bindings
  const nextBindings = next.bindings
  const sameUnsupportedRows = sameUnsupported(previous.unsupported, next.unsupported)
  const sameAvailability = sameAvailable(previous.available, next.available)
  let changed =
    previous.telegramAvailable !== next.telegramAvailable ||
    !sameUnsupportedRows ||
    !sameAvailability
  let ranOut = false
  let wasRanOut = false
  let bindings = nextBindings

  if (previousBindings.length !== nextBindings.length) {
    changed = true
    for (const row of previousBindings) {
      if (row.provider === provider && !row.paired && row.activity === 'expired') {
        wasRanOut = true
        break
      }
    }
    for (const row of nextBindings) {
      if (row.provider === provider && !row.paired && row.activity === 'expired') {
        ranOut = true
        break
      }
    }
  } else {
    let reconciled: MessagingConnection[] | undefined
    for (let index = 0; index < nextBindings.length; index++) {
      const before = previousBindings[index]!
      const after = nextBindings[index]!
      const beforeProvider = before.provider
      const afterProvider = after.provider
      const beforePaired = before.paired
      const afterPaired = after.paired
      const beforeActivity = before.activity
      const afterActivity = after.activity
      if (afterProvider === provider && !afterPaired && afterActivity === 'expired') ranOut = true
      if (beforeProvider === provider && !beforePaired && beforeActivity === 'expired')
        wasRanOut = true
      if (
        before === after ||
        (before.id === after.id &&
          beforeProvider === afterProvider &&
          before.username === after.username &&
          before.team === after.team &&
          before.read === after.read &&
          before.post === after.post &&
          beforePaired === afterPaired &&
          before.provedAt === after.provedAt &&
          beforeActivity === afterActivity)
      ) {
        if (reconciled) reconciled.push(before)
        continue
      }
      changed = true
      const rebuilt = reconciled ?? previousBindings.slice(0, index)
      rebuilt.push(after)
      reconciled = rebuilt
    }
    if (!changed) return { connections: previous, changed: false, ranOut, wasRanOut }
    if (reconciled) bindings = reconciled
  }
  if (!changed) return { connections: previous, changed: false, ranOut, wasRanOut }

  const unsupported = sameUnsupportedRows ? previous.unsupported : next.unsupported
  const available = sameAvailability ? previous.available : next.available
  const connections: MessagingConnections =
    available === undefined
      ? { ...next, bindings, unsupported }
      : { ...next, bindings, unsupported, available }
  return { connections, changed: true, ranOut, wasRanOut }
}
