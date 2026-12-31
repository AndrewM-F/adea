/*
 * Pure usage-limit projections and row reconciliation for the Usage limits pane.
 *
 * The desktop shell hands the pane fresh rows on every read, even when nothing changed. A row's
 * summary, other-model line, detail, and bar window all read the same windows and timestamps;
 * projecting them once and reusing immutable rows whose values did not change keeps unchanged
 * refreshes away from every row's DOM and formatting work.
 */
import type { ConnectableHarness } from '@adea-ai/types/dev-runtime'

import type { MergedMachineUsage } from './machine-usage'
import {
  formatUsageBalance,
  type UsageLimitAccount,
  type UsageLimitProvider,
  type UsageLimitWindow,
} from './platform'

/**
 * The tool whose sign-in a provider's usage is read with, where discovery can tell that it is signed
 * in. Not OpenCode: discovery only knows that it has run, so its row goes by the key alone.
 */
const HARNESSES: Partial<Record<UsageLimitProvider, string>> = {
  claude: 'claude-code',
  codex: 'codex',
  antigravity: 'antigravity',
  kilo: 'kilo',
}

/** The usage providers whose tool is signed in on this computer. */
export function usageConnectedElsewhere(
  harnesses: readonly ConnectableHarness[] | undefined
): ReadonlySet<UsageLimitProvider> {
  const signedIn = new Set<string>()
  if (harnesses) {
    for (const harness of harnesses) {
      if (harness.auth === 'ready') signedIn.add(harness.harnessId)
    }
  }
  const providers = new Set<UsageLimitProvider>()
  for (const provider in HARNESSES) {
    if (signedIn.has(HARNESSES[provider as UsageLimitProvider]!)) {
      providers.add(provider as UsageLimitProvider)
    }
  }
  return providers
}

/** Whether two provider sets say the same thing, so a focus refresh need not reach the rows. */
export function sameUsageProviderSet(
  left: ReadonlySet<UsageLimitProvider> | undefined,
  right: ReadonlySet<UsageLimitProvider> | undefined
): boolean {
  if (left === right) return true
  if (!left || !right || left.size !== right.size) return false
  for (const provider of left) if (!right.has(provider)) return false
  return true
}

/** A row whose tool is signed in while this host found nothing it may read. */
export function connectedOnly(
  account: UsageLimitAccount,
  elsewhere: ReadonlySet<UsageLimitProvider> | undefined
): boolean {
  return !account.detected && Boolean(elsewhere?.has(account.provider))
}

type WindowFacts = Readonly<{
  tightest: UsageLimitWindow | undefined
  reached: Readonly<{ until?: string }> | undefined
  reachedUntilMs: number | undefined
  ownWindows: number
  otherWindows: number
}>

/** One pass over an account's windows for every projection that needs its tightest or spent ones. */
function analyzeWindows(account: UsageLimitAccount, now: number): WindowFacts {
  const antigravity = account.provider === 'antigravity'
  const canReach = account.state === 'ok' || Boolean(account.stale)
  const windows = account.windows
  let tightest: UsageLimitWindow | undefined
  let tightestPercent = Number.NEGATIVE_INFINITY
  let ownWindows = 0
  let otherWindows = 0
  let spent = false
  let spentNoReset = false
  let until: string | undefined
  let untilMs: number | undefined
  let latest = Number.NEGATIVE_INFINITY
  for (let index = 0; index < windows.length; index += 1) {
    const window = windows[index]!
    const usedPercent = window.usedPercent
    if (!tightest || usedPercent > tightestPercent) {
      tightest = window
      tightestPercent = usedPercent
    }
    if (antigravity) {
      if (window.modelFamily === undefined) ownWindows += 1
      else otherWindows += 1
    }
    if (canReach && usedPercent >= 100 && window.modelFamily === undefined) {
      const resetsAt = window.resetsAt
      if (!resetsAt) {
        spent = true
        spentNoReset = true
      } else {
        const at = Date.parse(resetsAt)
        if (at > now) {
          spent = true
          if (until === undefined || at >= latest) {
            latest = at
            until = resetsAt
            untilMs = at
          }
        }
      }
    }
  }
  return {
    tightest,
    reached: !spent ? undefined : spentNoReset ? {} : until ? { until } : {},
    reachedUntilMs: untilMs,
    ownWindows,
    otherWindows,
  }
}

const windowLeft = (window: UsageLimitWindow) =>
  `${window.label} ${Math.round(100 - window.usedPercent)}% left`

/** The windows with the one the bar shows (the tightest) first, the rest in their own order. */
const tightestFirstText = (
  windows: readonly UsageLimitWindow[],
  tightest: UsageLimitWindow | undefined
): string => {
  let text = ''
  if (tightest) text = windowLeft(tightest)
  for (const window of windows) {
    if (window === tightest) continue
    const part = windowLeft(window)
    text = text ? `${text} · ${part}` : part
  }
  return text
}

/** Antigravity's own 5-hour and week windows, in their order, as one line. */
const antigravitySummaryText = (
  windows: readonly UsageLimitWindow[],
  ownWindows: number
): string => {
  const own = ownWindows > 0
  let text = ''
  for (const window of windows) {
    if (own && window.modelFamily !== undefined) continue
    const part = windowLeft(window)
    text = text ? `${text} · ${part}` : part
  }
  return text
}

/** Antigravity's other-model windows, unless they are all the row has. */
const antigravityOtherModelsText = (
  windows: readonly UsageLimitWindow[],
  otherWindows: number
): string | undefined => {
  if (otherWindows === 0 || otherWindows === windows.length) return undefined
  let text = ''
  for (const window of windows) {
    if (window.modelFamily === undefined) continue
    const part = windowLeft(window)
    text = text ? `${text} · ${part}` : part
  }
  return text
}

/** The row's second line of limits, for the models metered apart from the account's own. */
export function usageLimitOtherModels(account: UsageLimitAccount): string | undefined {
  if (account.sameAccountAs || (account.state !== 'ok' && !account.stale)) return undefined
  if (account.provider !== 'antigravity') return undefined
  let others = 0
  let text = ''
  const windows = account.windows
  for (const window of windows) {
    if (window.modelFamily === undefined) continue
    others += 1
    const part = windowLeft(window)
    text = text ? `${text} · ${part}` : part
  }
  // Alone, they are the first line already.
  if (others === 0 || others === windows.length) return undefined
  return text
}

const otherModelsFromFacts = (
  account: UsageLimitAccount,
  facts: WindowFacts
): string | undefined => {
  if (account.sameAccountAs || (account.state !== 'ok' && !account.stale)) return undefined
  if (account.provider !== 'antigravity') return undefined
  return antigravityOtherModelsText(account.windows, facts.otherWindows)
}

/**
 * A window the provider reports as used up, still before its reset: the account is limited until
 * the last such reset (adea#403). Without a reset it is limited for an unknown time. A window that
 * meters one model family alone (Claude's Opus week) stops that family, not the account.
 */
export function usageLimitReached(
  account: UsageLimitAccount,
  now = Date.now()
): Readonly<{ until?: string }> | undefined {
  if (account.state !== 'ok' && !account.stale) return undefined
  return analyzeWindows(account, now).reached
}

const summaryFromFacts = (
  account: UsageLimitAccount,
  elsewhere: ReadonlySet<UsageLimitProvider> | undefined,
  facts: WindowFacts
): string => {
  if (connectedOnly(account, elsewhere)) return 'No usage limits read'
  // The provider's own ids say this is an account another row already shows: count it once.
  if (account.sameAccountAs) return `Same account as ${account.sameAccountAs} · counted once`
  const plan = account.plan ? `${account.plan} · ` : ''
  // A failed read keeps the last good figures, followed by why the latest read failed.
  if (
    (account.state === 'ok' || account.stale) &&
    (account.windows.length > 0 || account.balance !== undefined)
  ) {
    let body = facts.reached ? 'Limit reached' : ''
    const balance = account.balance
    if (balance) {
      const balancePart =
        balance.limit !== undefined && balance.limit > 0
          ? `${formatUsageBalance(balance)} of ${formatUsageBalance({ remaining: balance.limit, currency: balance.currency })} left`
          : `${formatUsageBalance(balance)} left`
      body = body ? `${body} · ${balancePart}` : balancePart
    }
    const labels =
      account.provider === 'antigravity'
        ? antigravitySummaryText(account.windows, facts.ownWindows)
        : tightestFirstText(account.windows, facts.tightest)
    if (labels) body = body ? `${body} · ${labels}` : labels
    if (account.stale && account.message) {
      body = body ? `${body} · ${account.message}` : account.message
    }
    return `${plan}${body}`
  }
  if (account.state === 'off')
    return account.needsConsent ? account.source : `${account.source} · Off`
  // Read, but the provider reported no window and no balance: unknown, never "unlimited".
  if (account.state === 'ok' && !account.message) return `${plan}No limits reported`
  return `${plan}${account.message ?? account.source}`
}

/** The row's one line: plan and windows when read, else why not. */
export function usageLimitSummary(
  account: UsageLimitAccount,
  elsewhere?: ReadonlySet<UsageLimitProvider>,
  now = Date.now()
): string {
  if (connectedOnly(account, elsewhere)) return 'No usage limits read'
  if (account.sameAccountAs) return `Same account as ${account.sameAccountAs} · counted once`
  if (
    (account.state === 'ok' || account.stale) &&
    (account.windows.length > 0 || account.balance !== undefined)
  ) {
    return summaryFromFacts(account, elsewhere, analyzeWindows(account, now))
  }
  const plan = account.plan ? `${account.plan} · ` : ''
  if (account.state === 'off')
    return account.needsConsent ? account.source : `${account.source} · Off`
  if (account.state === 'ok' && !account.message) return `${plan}No limits reported`
  return `${plan}${account.message ?? account.source}`
}

/** How long ago `at` was: `just now`, `3 min ago`, `2 h ago`, `4 days ago`. */
const agoFromMs = (at: string | undefined, atMs: number, now: number): string | undefined => {
  if (!at) return undefined
  const minutes = Math.max(0, Math.round((now - atMs) / 60_000))
  if (!Number.isFinite(minutes)) return undefined
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`
}

const ageTextFromMs = (
  account: UsageLimitAccount,
  fetchedAtMs: number,
  now: number
): string | undefined => {
  const when = agoFromMs(account.fetchedAt, fetchedAtMs, now)
  if (!when) return undefined
  // Figures another machine read for this same account (adea#403).
  return account.readOn ? `Read ${when} on ${account.readOn}` : `Read ${when}`
}

/** When a window resets: its weekday and time, or its date once that weekday could mean another. */
const resetTime = (atMs: number, now: number) =>
  new Date(atMs).toLocaleString(undefined, {
    ...(atMs - now < 6 * 86_400_000 ? { weekday: 'short' } : { month: 'short', day: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
  })

const detailFromFacts = (
  account: UsageLimitAccount,
  facts: WindowFacts,
  fetchedAtMs: number,
  now: number
): string | undefined => {
  if (account.sameAccountAs) return undefined
  // An isolated account whose own ids could not be read is never merged with another row.
  const unverified =
    account.profileId && account.identity === 'unverified' ? 'Account not verified' : undefined
  // The same verified account on the person's other machines, counted here once (adea#403).
  const alsoOn = account.alsoOn?.length ? `Also on ${account.alsoOn.join(', ')}` : undefined
  if (account.windows.length === 0 && account.balance === undefined) {
    let text = ''
    if (unverified) text = unverified
    if (alsoOn) text = text ? `${text} · ${alsoOn}` : alsoOn
    return text || undefined
  }
  const reached = facts.reached
  let resets: string | undefined
  if (reached) {
    if (reached.until) {
      const untilMs = facts.reachedUntilMs ?? Date.parse(reached.until)
      resets = `Limited until ${resetTime(untilMs, now)}`
    } else {
      resets = 'Limited, no reset time reported'
    }
  } else {
    const tightest = facts.tightest
    if (tightest?.resetsAt) {
      const at = Date.parse(tightest.resetsAt)
      if (at > now) resets = `${tightest.label} resets ${resetTime(at, now)}`
    }
  }
  const source =
    account.basis === 'session_log'
      ? 'From the last session log'
      : account.basis === 'provider'
        ? `Reported by ${account.label}`
        : undefined
  const age = ageTextFromMs(account, fetchedAtMs, now)
  let text = ''
  if (resets) text = resets
  if (age) text = text ? `${text} · ${age}` : age
  if (source) text = text ? `${text} · ${source}` : source
  if (unverified) text = text ? `${text} · ${unverified}` : unverified
  if (alsoOn) text = text ? `${text} · ${alsoOn}` : alsoOn
  return text || undefined
}

/**
 * The row's second line once figures exist: when the tightest window resets, how old the reading
 * is, and where it came from (the provider's answer, or the tool's own session log).
 */
export function usageLimitDetail(account: UsageLimitAccount, now = Date.now()): string | undefined {
  if (account.sameAccountAs) return undefined
  const facts = analyzeWindows(account, now)
  const fetchedAtMs = account.fetchedAt ? Date.parse(account.fetchedAt) : Number.NaN
  return detailFromFacts(account, facts, fetchedAtMs, now)
}

/** One machine's status line under its name (adea#403). */
export function machineUsageSummary(machine: MergedMachineUsage, now = Date.now()): string {
  if (machine.status === 'unsupported') return 'Update ADEA there to see its usage limits'
  if (machine.status === 'unavailable') return 'Cannot be reached now'
  const observedAtMs = machine.observedAt ? Date.parse(machine.observedAt) : Number.NaN
  const when = agoFromMs(machine.observedAt, observedAtMs, now)
  if (machine.status === 'stale')
    return when ? `Cannot be reached now · last read ${when}` : 'Cannot be reached now'
  const above =
    machine.merged === 0
      ? undefined
      : `${machine.merged === 1 ? 'One account' : `${machine.merged} accounts`} counted above`
  if (machine.accounts.length === 0 && !above) return 'No usage limits turned on there'
  if (when) return above ? `Read ${when} · ${above}` : `Read ${when}`
  return above ?? ''
}

/** Everything one row's summary view draws, from one window scan and one clock reading. */
export type UsageRowProjection = Readonly<{
  title: string
  fetchedTitle: string | undefined
  summary: string
  otherModels: string | undefined
  detail: string | undefined
  barWindow: UsageLimitWindow | undefined
}>

export function usageRowProjection(
  account: UsageLimitAccount,
  elsewhere?: ReadonlySet<UsageLimitProvider>,
  now = Date.now()
): UsageRowProjection {
  const facts = analyzeWindows(account, now)
  const fetchedAtMs = account.fetchedAt ? Date.parse(account.fetchedAt) : Number.NaN
  const title = account.label
    ? account.profileLabel
      ? `${account.label} · ${account.profileLabel}`
      : account.label
    : (account.profileLabel ?? '')
  return {
    title,
    fetchedTitle: account.fetchedAt ? `Read ${new Date(fetchedAtMs).toLocaleString()}` : undefined,
    summary: summaryFromFacts(account, elsewhere, facts),
    otherModels: otherModelsFromFacts(account, facts),
    detail: detailFromFacts(account, facts, fetchedAtMs, now),
    barWindow: account.state === 'ok' || account.stale ? facts.tightest : undefined,
  }
}

/** One row per account: the machine's own sign-in by provider, an isolated one by its id. */
export function usageLimitRowKey(account: UsageLimitAccount): string {
  return account.profileId ? `${account.provider}:${account.profileId}` : account.provider
}

const sameWindow = (left: UsageLimitWindow, right: UsageLimitWindow): boolean =>
  left === right ||
  (left.id === right.id &&
    left.label === right.label &&
    left.usedPercent === right.usedPercent &&
    left.resetsAt === right.resetsAt &&
    left.kind === right.kind &&
    left.windowSeconds === right.windowSeconds &&
    left.modelFamily === right.modelFamily)

const sameWindows = (
  left: readonly UsageLimitWindow[] | undefined,
  right: readonly UsageLimitWindow[] | undefined
): boolean => {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (!sameWindow(left[index]!, right[index]!)) return false
  }
  return true
}

const sameBalance = (left: UsageLimitAccount['balance'], right: UsageLimitAccount['balance']) => {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.remaining === right.remaining &&
    left.currency === right.currency &&
    left.limit === right.limit &&
    left.spent === right.spent
  )
}

const sameStrings = (left: readonly string[] | undefined, right: readonly string[] | undefined) => {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

/** Whether two account rows carry exactly the values the pane draws and acts on. */
export function sameUsageLimitAccount(left: UsageLimitAccount, right: UsageLimitAccount): boolean {
  if (left === right) return true
  return (
    left.provider === right.provider &&
    left.kind === right.kind &&
    left.family === right.family &&
    left.label === right.label &&
    left.source === right.source &&
    left.detected === right.detected &&
    left.connected === right.connected &&
    left.needsConsent === right.needsConsent &&
    left.acceptsKey === right.acceptsKey &&
    left.hasKey === right.hasKey &&
    left.state === right.state &&
    left.renew === right.renew &&
    left.installUrl === right.installUrl &&
    left.plan === right.plan &&
    left.message === right.message &&
    sameWindows(left.windows, right.windows) &&
    sameBalance(left.balance, right.balance) &&
    left.fetchedAt === right.fetchedAt &&
    left.stale === right.stale &&
    left.basis === right.basis &&
    left.profileId === right.profileId &&
    left.profileLabel === right.profileLabel &&
    left.identity === right.identity &&
    left.accountKey === right.accountKey &&
    left.sameAccountAs === right.sameAccountAs &&
    sameStrings(left.alsoOn, right.alsoOn) &&
    left.readOn === right.readOn
  )
}

const reconcileAccounts = (
  previous: readonly UsageLimitAccount[] | undefined,
  next: readonly UsageLimitAccount[]
): readonly UsageLimitAccount[] => {
  if (!previous || previous === next) return next
  let same = previous.length === next.length
  const limit = Math.min(previous.length, next.length)
  const reconciled: UsageLimitAccount[] = []
  for (let index = 0; index < next.length; index += 1) {
    const nextAccount = next[index]!
    const previousAccount = index < limit ? previous[index]! : undefined
    if (previousAccount && sameUsageLimitAccount(previousAccount, nextAccount)) {
      reconciled.push(previousAccount)
    } else {
      reconciled.push(nextAccount)
      same = false
    }
  }
  return same ? previous : reconciled
}

/** Reuses rows whose values did not change, so the keyed rows keep their DOM and focus. */
export function reconcileUsageAccounts(
  previous: readonly UsageLimitAccount[] | undefined,
  next: readonly UsageLimitAccount[]
): readonly UsageLimitAccount[] {
  return reconcileAccounts(previous, next)
}

export type UsageLimitsView = Readonly<{
  accounts: readonly UsageLimitAccount[]
  machines: readonly MergedMachineUsage[]
}>

const sameMachineHeader = (left: MergedMachineUsage, right: MergedMachineUsage): boolean =>
  left.machineId === right.machineId &&
  left.name === right.name &&
  left.status === right.status &&
  left.observedAt === right.observedAt &&
  left.merged === right.merged

/** Reuses unchanged merged rows, machines, and status arrays so an unrelated update stays local. */
export function reconcileUsageView(
  previous: UsageLimitsView | undefined,
  next: UsageLimitsView
): UsageLimitsView {
  if (!previous || previous === next) return next
  const accounts = reconcileAccounts(previous.accounts, next.accounts)
  const previousMachines = previous.machines
  const machines: MergedMachineUsage[] = []
  let sameMachines = previousMachines.length === next.machines.length
  for (let index = 0; index < next.machines.length; index += 1) {
    const nextMachine = next.machines[index]!
    let previousMachine: MergedMachineUsage | undefined = previousMachines[index]
    if (previousMachine?.machineId !== nextMachine.machineId) {
      previousMachine = previousMachines.find(
        (machine) => machine.machineId === nextMachine.machineId
      )
    }
    if (!previousMachine) {
      machines.push(nextMachine)
      sameMachines = false
      continue
    }
    if (previousMachine !== previousMachines[index]) sameMachines = false
    const machineAccounts = reconcileAccounts(previousMachine.accounts, nextMachine.accounts)
    if (
      sameMachineHeader(previousMachine, nextMachine) &&
      machineAccounts === previousMachine.accounts
    ) {
      machines.push(previousMachine)
    } else {
      machines.push(
        machineAccounts === nextMachine.accounts
          ? nextMachine
          : { ...nextMachine, accounts: machineAccounts }
      )
      sameMachines = false
    }
  }
  const finalAccounts = accounts === previous.accounts ? previous.accounts : accounts
  const finalMachines = sameMachines ? previousMachines : machines
  if (finalAccounts === previous.accounts && finalMachines === previousMachines) return previous
  if (finalAccounts === next.accounts && finalMachines === next.machines) return next
  return { accounts: finalAccounts, machines: finalMachines }
}
