/*
 * Settings › Providers › Usage limits: the subscriptions whose plan usage Home's Usage left shows,
 * and where a person signs in to Claude Code, Codex, Antigravity or Grok Build with the tool's own
 * browser flow. The desktop shell finds each provider's own sign-in on this machine. Those of Codex,
 * Claude Code (from its file) and Grok Build are used with no click; the macOS Keychain, Antigravity
 * and OpenCode wait for a row's Connect. A row then turns its provider on or off, and OpenCode takes
 * a pasted key when no sign-in is found. No credential reaches this pane.
 *
 * Discovery may know a tool is signed in when this host has nothing to read, such as a sign-in an
 * isolated profile may not read. Such a row says Connected, with no limits, never "Not signed in".
 */
import type { ConnectableHarness } from '@adea-ai/types/dev-runtime'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { For, Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js'

import { mergeMachineUsage, type MergedMachineUsage } from './machine-usage'
import {
  formatUsageBalance,
  tightestUsageWindow,
  type MachineUsage,
  type UsageLimitAccount,
  type UsageLimitProvider,
  type UsageLimitWindow,
  type UsageLimitsService,
  type WorkspaceConnectionsService,
} from './platform'
import { focusWithAttentionOnMount } from './focus-attention'
import { ProviderMark } from './provider-mark'

const MARKS: Record<UsageLimitProvider, string> = {
  claude: 'anthropic',
  codex: 'openai',
  antigravity: 'antigravity',
  grok: 'grok',
  opencode: 'opencode',
  minimax: 'minimax',
  deepseek: 'deepseek',
  openrouter: 'openrouter',
  moonshot: 'moonshot',
  kilo: 'kilo',
}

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

const KEY_LABELS: Partial<Record<UsageLimitProvider, string>> = {
  opencode: 'OpenCode API key',
  minimax: 'MiniMax API key',
  deepseek: 'DeepSeek API key',
  openrouter: 'OpenRouter API key',
  moonshot: 'Moonshot API key',
  kilo: 'Kilo API key',
}

/** The usage providers whose tool is signed in on this computer. */
export function usageConnectedElsewhere(
  harnesses: readonly ConnectableHarness[] | undefined
): ReadonlySet<UsageLimitProvider> {
  const signedIn = new Set(
    harnesses?.filter(({ auth }) => auth === 'ready').map(({ harnessId }) => harnessId)
  )
  return new Set(
    (Object.keys(HARNESSES) as UsageLimitProvider[]).filter((provider) =>
      signedIn.has(HARNESSES[provider]!)
    )
  )
}

/** A row whose tool is signed in while this host found nothing it may read. */
function connectedOnly(
  account: UsageLimitAccount,
  elsewhere: ReadonlySet<UsageLimitProvider> | undefined
): boolean {
  return !account.detected && Boolean(elsewhere?.has(account.provider))
}

/** The windows with the one the bar shows (the tightest) first, the rest in their own order. */
function leadingTightest(windows: readonly UsageLimitWindow[]): UsageLimitWindow[] {
  const tightest = tightestUsageWindow(windows)
  return tightest ? [tightest, ...windows.filter((window) => window !== tightest)] : [...windows]
}

const windowsLeft = (windows: readonly UsageLimitWindow[]) =>
  windows.map((window) => `${window.label} ${Math.round(100 - window.usedPercent)}% left`)

/**
 * Antigravity meters the other makers' models (Claude and GPT) apart from its own, so those have a
 * line of their own under the account's 5-hour and week limits.
 */
const onOwnLine = (account: UsageLimitAccount, window: UsageLimitWindow) =>
  account.provider === 'antigravity' && window.modelFamily !== undefined

/** The windows of the row's first line. Antigravity's keep their order: 5-hour, then week. */
function summaryWindows(account: UsageLimitAccount): readonly UsageLimitWindow[] {
  if (account.provider !== 'antigravity') return leadingTightest(account.windows)
  const own = account.windows.filter((window) => !onOwnLine(account, window))
  return own.length > 0 ? own : account.windows
}

/** The row's second line of limits, for the models metered apart from the account's own. */
export function usageLimitOtherModels(account: UsageLimitAccount): string | undefined {
  if (account.sameAccountAs || (account.state !== 'ok' && !account.stale)) return undefined
  const others = account.windows.filter((window) => onOwnLine(account, window))
  // Alone, they are the first line already.
  if (others.length === 0 || others.length === account.windows.length) return undefined
  return windowsLeft(others).join(' · ')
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
  const spent = account.windows.filter(
    (window) =>
      window.usedPercent >= 100 &&
      window.modelFamily === undefined &&
      (!window.resetsAt || Date.parse(window.resetsAt) > now)
  )
  if (spent.length === 0) return undefined
  if (spent.some((window) => !window.resetsAt)) return {}
  const until = spent
    .map((window) => window.resetsAt!)
    .toSorted((left, right) => Date.parse(left) - Date.parse(right))
    .at(-1)
  return until ? { until } : {}
}

/** When a window resets: its weekday and time, or its date once that weekday could mean another. */
const resetTime = (at: string, now: number) =>
  new Date(at).toLocaleString(undefined, {
    ...(Date.parse(at) - now < 6 * 86_400_000
      ? { weekday: 'short' }
      : { month: 'short', day: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
  })

/** The row's one line: plan and windows when read, else why not. */
export function usageLimitSummary(
  account: UsageLimitAccount,
  elsewhere?: ReadonlySet<UsageLimitProvider>,
  now = Date.now()
): string {
  if (connectedOnly(account, elsewhere)) return 'No usage limits read'
  // The provider's own ids say this is an account another row already shows: count it once.
  if (account.sameAccountAs) return `Same account as ${account.sameAccountAs} · counted once`
  const plan = account.plan ? `${account.plan} · ` : ''
  // A failed read keeps the last good figures, followed by why the latest read failed.
  if (
    (account.state === 'ok' || account.stale) &&
    (account.windows.length > 0 || account.balance !== undefined)
  ) {
    const balancePart = account.balance
      ? account.balance.limit !== undefined && account.balance.limit > 0
        ? `${formatUsageBalance(account.balance)} of ${formatUsageBalance({ remaining: account.balance.limit, currency: account.balance.currency })} left`
        : `${formatUsageBalance(account.balance)} left`
      : undefined
    return `${plan}${[
      ...(usageLimitReached(account, now) ? ['Limit reached'] : []),
      ...(balancePart ? [balancePart] : []),
      ...windowsLeft(summaryWindows(account)),
      ...(account.stale && account.message ? [account.message] : []),
    ].join(' · ')}`
  }
  if (account.state === 'off')
    return account.needsConsent ? account.source : `${account.source} · Off`
  // Read, but the provider reported no window and no balance: unknown, never "unlimited".
  if (account.state === 'ok' && !account.message) return `${plan}No limits reported`
  return `${plan}${account.message ?? account.source}`
}

/** How long ago `at` was: `just now`, `3 min ago`, `2 h ago`, `4 days ago`. */
const ago = (at: string | undefined, now: number): string | undefined => {
  if (!at) return undefined
  const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000))
  if (!Number.isFinite(minutes)) return undefined
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`
}

const ageText = (account: UsageLimitAccount, now: number): string | undefined => {
  const when = ago(account.fetchedAt, now)
  if (!when) return undefined
  // Figures another machine read for this same account (adea#403).
  return account.readOn ? `Read ${when} on ${account.readOn}` : `Read ${when}`
}

/**
 * The row's second line once figures exist: when the tightest window resets, how old the reading
 * is, and where it came from (the provider's answer, or the tool's own session log).
 */
export function usageLimitDetail(account: UsageLimitAccount, now = Date.now()): string | undefined {
  if (account.sameAccountAs) return undefined
  // An isolated account whose own ids could not be read is never merged with another row.
  const unverified =
    account.profileId && account.identity === 'unverified' ? 'Account not verified' : undefined
  // The same verified account on the person's other machines, counted here once (adea#403).
  const alsoOn = account.alsoOn?.length ? `Also on ${account.alsoOn.join(', ')}` : undefined
  if (account.windows.length === 0 && account.balance === undefined)
    return [unverified, alsoOn].filter(Boolean).join(' · ') || undefined
  const tightest = tightestUsageWindow(account.windows)
  const reached = usageLimitReached(account, now)
  const resets = reached
    ? reached.until
      ? `Limited until ${resetTime(reached.until, now)}`
      : 'Limited, no reset time reported'
    : tightest?.resetsAt && Date.parse(tightest.resetsAt) > now
      ? `${tightest.label} resets ${resetTime(tightest.resetsAt, now)}`
      : undefined
  const source =
    account.basis === 'session_log'
      ? 'From the last session log'
      : account.basis === 'provider'
        ? `Reported by ${account.label}`
        : undefined
  const parts = [resets, ageText(account, now), source, unverified, alsoOn].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : undefined
}

/** One machine's status line under its name (adea#403). */
export function machineUsageSummary(machine: MergedMachineUsage, now = Date.now()): string {
  if (machine.status === 'unsupported') return 'Update ADEA there to see its usage limits'
  if (machine.status === 'unavailable') return 'Cannot be reached now'
  const when = ago(machine.observedAt, now)
  if (machine.status === 'stale')
    return when ? `Cannot be reached now · last read ${when}` : 'Cannot be reached now'
  const above =
    machine.merged === 0
      ? undefined
      : `${machine.merged === 1 ? 'One account' : `${machine.merged} accounts`} counted above`
  if (machine.accounts.length === 0 && !above) return 'No usage limits turned on there'
  return [when ? `Read ${when}` : undefined, above].filter(Boolean).join(' · ')
}

/** One row per account: the machine's own sign-in by provider, an isolated one by its id. */
const rowKey = (account: UsageLimitAccount) =>
  account.profileId ? `${account.provider}:${account.profileId}` : account.provider

/** A row's mark, name, summary, detail and bar: the same for this machine's rows and others'. */
function UsageRowSummary(props: {
  account: UsageLimitAccount
  connectedElsewhere?: ReadonlySet<UsageLimitProvider>
}) {
  return (
    <div class="flex min-w-0 flex-auto items-center gap-3">
      <span class="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
        <ProviderMark
          providerId={MARKS[props.account.provider]}
          name={props.account.label}
          class="size-4"
        />
      </span>
      <div class="flex min-w-0 flex-auto flex-col gap-1">
        <span
          class="truncate text-sm font-medium"
          title={[props.account.label, props.account.profileLabel].filter(Boolean).join(' · ')}
        >
          {props.account.label}
          <Show when={props.account.profileLabel}>
            {(name) => <span class="text-muted-foreground"> · {name()}</span>}
          </Show>
        </span>
        <span
          class="text-sm text-pretty text-muted-foreground contain-inline-size"
          title={
            props.account.fetchedAt
              ? `Read ${new Date(props.account.fetchedAt).toLocaleString()}`
              : undefined
          }
        >
          {usageLimitSummary(props.account, props.connectedElsewhere)}
        </span>
        <Show when={usageLimitOtherModels(props.account)}>
          {(others) => (
            <span
              class="text-sm text-pretty text-muted-foreground contain-inline-size"
              data-slot="usage-limit-other-models"
            >
              {others()}
            </span>
          )}
        </Show>
        <Show when={usageLimitDetail(props.account)}>
          {(detail) => (
            <span
              class="text-xs text-muted-foreground contain-inline-size"
              data-slot="usage-limit-detail"
            >
              {detail()}
            </span>
          )}
        </Show>
        <Show
          when={
            (props.account.state === 'ok' || props.account.stale) &&
            tightestUsageWindow(props.account.windows)
          }
        >
          {(window) => (
            <Progress
              class="max-w-56"
              aria-label={`${props.account.label} ${window().label} left`}
              hideValue
              value={100 - window().usedPercent}
            />
          )}
        </Show>
      </div>
    </div>
  )
}

/** Another machine's name and status, then its rows: read only, nothing here changes them. */
function MachineUsageRows(props: { machine: MergedMachineUsage }) {
  return (
    <>
      <div
        data-slot="usage-limit-machine"
        data-machine-id={props.machine.machineId}
        data-status={props.machine.status}
        class="flex min-w-0 flex-col gap-1 p-4"
      >
        <span class="truncate text-sm font-medium">On {props.machine.name}</span>
        <span class="text-sm text-pretty text-muted-foreground contain-inline-size">
          {machineUsageSummary(props.machine)}
        </span>
      </div>
      <For each={props.machine.accounts}>
        {(account) => (
          <div
            data-slot="usage-limit-row"
            data-provider={account.provider}
            data-machine-id={props.machine.machineId}
            class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4"
          >
            <UsageRowSummary account={account} />
          </div>
        )}
      </For>
    </>
  )
}

/** Usage limits with what discovery knows of each tool's sign-in; a browser has neither. */
export default function UsageLimitsSection(props: {
  connections?: WorkspaceConnectionsService
  usageLimits?: UsageLimitsService
}) {
  const [harnesses, setHarnesses] = createSignal<readonly ConnectableHarness[]>()
  const read = () =>
    void props.connections?.load().then(
      (snapshot) => setHarnesses(snapshot.connections.availableHarnesses),
      () => undefined
    )
  onSettled(() => {
    read()
    // One may be installed, or signed in to, in a terminal while this page is open.
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  })
  return (
    <Show
      when={props.usageLimits}
      fallback={
        <SettingsSection title="Usage limits">
          <EmptyDescription role="status" class="m-4">
            Manage providers in ADEA Desktop.
          </EmptyDescription>
        </SettingsSection>
      }
    >
      {(service) => (
        <UsageLimitsPane
          service={service()}
          connectedElsewhere={usageConnectedElsewhere(harnesses())}
        />
      )}
    </Show>
  )
}

export function UsageLimitsPane(props: {
  service: UsageLimitsService
  /** Providers whose tool is signed in (see `usageConnectedElsewhere`). */
  connectedElsewhere?: ReadonlySet<UsageLimitProvider>
}) {
  const [accounts, setAccounts] = createSignal<readonly UsageLimitAccount[]>()
  /** The rows whose change is being saved. */
  const [busy, setBusy] = createSignal<readonly string[]>([])
  const [error, setError] = createSignal<string>()
  // A sign-in or change that failed is a toast; the rows keep their place.
  createNoticeToast(error, { key: 'usage-limits-error' })
  // A list that could not be read: the section says so in place of the rows.
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [keyFor, setKeyFor] = createSignal<UsageLimitProvider>()
  const [key, setKey] = createSignal('')
  /** The form takes its focused control with it, so the keys go back to the button that opened it. */
  const closeKeyForm = (provider: UsageLimitProvider) => {
    // Another account's form, opened while this one saved, keeps its text.
    if (keyFor() !== provider) return
    setKey('')
    setKeyFor(undefined)
    document.querySelector<HTMLElement>(`[data-usage-key="${provider}"]`)?.focus()
  }

  // The person's other machines (adea#403), read once while the pane is open. A machine that
  // cannot be read is listed as such; the whole list failing leaves this machine's rows alone.
  const [machines, setMachines] = createSignal<readonly MachineUsage[]>([])

  /** Changes begun and finished here: a refresh that began before one never replaces its answer. */
  let changes = 0
  onSettled(() => {
    void props.service
      .read()
      .then((rows) => {
        setAccounts(rows)
        // Rows due for a read answer from their last one; the refresh waits for the new figures.
        const before = changes
        void props.service
          .read({ refresh: true })
          .then((fresh) => changes === before && setAccounts(fresh))
          .catch(() => undefined)
      })
      .catch(() => setLoadFailed(true))
    void props.service
      .machines?.()
      .then(setMachines)
      .catch(() => undefined)
    // A tool may be installed, or signed in to, in a terminal while this page is open.
    const reread = () => {
      const before = changes
      void props.service
        .read()
        .then((rows) => {
          if (changes !== before) return
          setAccounts(rows)
          setLoadFailed(false)
        })
        .catch(() => undefined)
    }
    window.addEventListener('focus', reread)
    return () => window.removeEventListener('focus', reread)
  })

  // Each verified account once: this machine's row, else the first machine that shows it.
  const view = createMemo(() => mergeMachineUsage(accounts() ?? [], machines()))

  // Every answer lists all the rows as the shell read them, so one that overlapped another change
  // may miss it: the rows are then read again once it is in.
  const apply = async (run: () => Promise<readonly UsageLimitAccount[]>) => {
    const started = ++changes
    try {
      const next = await run()
      if (changes === started) setAccounts(next)
    } finally {
      const alone = changes === started
      const ended = ++changes
      if (!alone)
        void props.service
          .read()
          .then((next) => changes === ended && setAccounts(next))
          .catch(() => undefined)
    }
  }

  const [renewing, setRenewing] = createSignal<UsageLimitProvider>()
  // Connect and Sign in go once they worked: the keys that pressed them go on to what took their
  // place in the row.
  let pressed: string | undefined
  createEffect(
    () => ({ accounts: accounts(), waiting: busy().length > 0 || renewing() !== undefined }),
    ({ waiting }) => {
      if (waiting || !pressed) return
      const active = document.activeElement
      if (!active || active === document.body) {
        document
          .querySelector<HTMLElement>(`[data-usage-row="${pressed}"] :is(button, input)`)
          ?.focus()
      }
      pressed = undefined
    }
  )
  const renew = async (account: UsageLimitAccount) => {
    const run = props.service.renew
    if (!run || renewing()) return
    pressed = rowKey(account)
    setRenewing(account.provider)
    setError(undefined)
    try {
      await apply(() => run(account.provider))
    } catch {
      setError(`Signing in to ${account.label} did not finish. Try again.`)
    } finally {
      setRenewing(undefined)
    }
  }

  const change = async (
    provider: UsageLimitProvider,
    connected: boolean,
    pasted?: string | null,
    profileId?: string
  ) => {
    const row = profileId ? `${provider}:${profileId}` : provider
    if (busy().includes(row)) return false
    pressed = row
    setBusy((rows) => [...rows, row])
    setError(undefined)
    try {
      await apply(() =>
        profileId
          ? props.service.connect(provider, connected, undefined, profileId)
          : props.service.connect(provider, connected, pasted)
      )
      return true
    } catch {
      setError('That change could not be saved.')
      return false
    } finally {
      setBusy((rows) => rows.filter((entry) => entry !== row))
    }
  }

  return (
    <SettingsSection
      title="Usage limits"
      help="Plan usage left on Home, read from each tool's own sign-in on this computer and on your other machines. An account signed in on more than one machine counts once."
    >
      <Show
        when={accounts()}
        fallback={
          <Show
            when={!loadFailed()}
            fallback={
              <EmptyDescription class="m-4">Usage limits are unavailable.</EmptyDescription>
            }
          >
            <div class="p-4">
              <LoadingSkeleton label="Loading usage limits" count={4} />
            </div>
          </Show>
        }
      >
        {/* Keyed: every answer lists fresh rows, and a switch keeps its focus through one. */}
        <For each={view().accounts} keyed={rowKey}>
          {(account) => (
            <>
              <div
                data-slot="usage-limit-row"
                data-usage-row={rowKey(account())}
                data-provider={account().provider}
                data-profile-id={account().profileId}
                class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4"
              >
                <UsageRowSummary
                  account={account()}
                  {...(props.connectedElsewhere
                    ? { connectedElsewhere: props.connectedElsewhere }
                    : {})}
                />
                <div class="ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
                  <Show
                    when={
                      props.service.renew &&
                      !account().profileId &&
                      !connectedOnly(account(), props.connectedElsewhere) &&
                      account().renew
                    }
                  >
                    {(kind) => {
                      const cancels = () =>
                        renewing() === account().provider && props.service.cancelRenew !== undefined
                      const action = () =>
                        cancels()
                          ? 'Cancel sign-in'
                          : kind() === 'renew'
                            ? 'Renew sign-in'
                            : 'Sign in'
                      return (
                        <Button
                          size="sm"
                          variant="outline"
                          data-usage-renew={account().provider}
                          aria-disabled={
                            renewing() !== undefined && !cancels() ? 'true' : undefined
                          }
                          aria-label={`${action()}: ${account().label}`}
                          title={
                            cancels()
                              ? undefined
                              : kind() === 'renew'
                                ? `${account().label} renews its sign-in by itself`
                                : `Opens the ${account().label} sign-in in your browser`
                          }
                          onClick={() => {
                            if (!cancels()) return void renew(account())
                            void props.service
                              .cancelRenew?.(account().provider)
                              .catch(() => setError("The sign-in couldn't be cancelled."))
                          }}
                        >
                          <Show when={renewing() === account().provider}>
                            <Spinner size="inline" label={false} />
                          </Show>
                          {action()}
                        </Button>
                      )
                    }}
                  </Show>
                  <Show
                    when={
                      account().acceptsKey &&
                      (!account().detected ||
                        account().hasKey ||
                        account().state === 'expired' ||
                        account().state === 'error')
                    }
                  >
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={`${account().hasKey ? 'Change key' : 'Add key'}: ${account().label}`}
                      aria-expanded={keyFor() === account().provider ? 'true' : 'false'}
                      data-usage-key={account().provider}
                      onClick={() => {
                        setKey('')
                        setKeyFor(keyFor() === account().provider ? undefined : account().provider)
                      }}
                    >
                      {account().hasKey ? 'Change key' : 'Add key'}
                    </Button>
                  </Show>
                  <Show
                    when={account().detected}
                    fallback={
                      <Show
                        when={connectedOnly(account(), props.connectedElsewhere)}
                        fallback={
                          <Show when={!account().acceptsKey && !account().renew}>
                            <Show
                              when={account().installUrl}
                              fallback={
                                <span class="text-sm text-muted-foreground">Not signed in</span>
                              }
                            >
                              {(url) => (
                                <Button
                                  as="a"
                                  href={url()}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  size="sm"
                                  variant="outline"
                                  aria-label={`Install ${account().label}`}
                                  title={`Opens the ${account().label} download page in your browser`}
                                >
                                  Install
                                </Button>
                              )}
                            </Show>
                          </Show>
                        }
                      >
                        <Badge variant="success" data-usage-connected={account().provider}>
                          Connected
                        </Badge>
                      </Show>
                    }
                  >
                    <Show
                      when={!account().needsConsent || account().connected}
                      fallback={
                        <Button
                          size="sm"
                          aria-disabled={busy().includes(rowKey(account())) ? 'true' : undefined}
                          aria-label={`Connect: ${account().label}${account().profileLabel ? ` (${account().profileLabel})` : ''}`}
                          onClick={() =>
                            void change(account().provider, true, undefined, account().profileId)
                          }
                        >
                          Connect
                        </Button>
                      }
                    >
                      <Switch
                        aria-label={`Show ${account().label}${account().profileLabel ? ` (${account().profileLabel})` : ''} on Home`}
                        checked={account().connected}
                        readOnly={busy().includes(rowKey(account()))}
                        onChange={(checked: boolean) =>
                          void change(account().provider, checked, undefined, account().profileId)
                        }
                      />
                    </Show>
                  </Show>
                </div>
              </div>
              <Show when={keyFor() === account().provider}>
                <form
                  aria-label={`${account().label} key`}
                  autocomplete="off"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void change(account().provider, true, key()).then((done) => {
                      if (done) closeKeyForm(account().provider)
                    })
                  }}
                >
                  <SettingsRow
                    orientation="vertical"
                    label={KEY_LABELS[account().provider] ?? 'Key'}
                  >
                    <div class="flex flex-wrap items-center gap-2">
                      <Input
                        ref={focusWithAttentionOnMount}
                        class="min-w-48 flex-1"
                        type="password"
                        aria-label={KEY_LABELS[account().provider] ?? 'Key'}
                        autocomplete="new-password"
                        spellcheck={false}
                        maxlength={8192}
                        value={key()}
                        onInput={(event) => setKey(event.currentTarget.value)}
                      />
                      <Button
                        type="submit"
                        disabled={!key().trim() || busy().includes(account().provider)}
                      >
                        Save
                      </Button>
                      <Show when={account().hasKey}>
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() =>
                            void change(account().provider, account().connected, null).then(
                              (done) => done && closeKeyForm(account().provider)
                            )
                          }
                        >
                          Remove
                        </Button>
                      </Show>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => closeKeyForm(account().provider)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </SettingsRow>
                </form>
              </Show>
            </>
          )}
        </For>
        <For each={view().machines}>{(machine) => <MachineUsageRows machine={machine} />}</For>
      </Show>
    </SettingsSection>
  )
}
