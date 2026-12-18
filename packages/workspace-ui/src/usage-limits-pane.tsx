/*
 * Settings › Providers › Usage limits: the subscriptions whose plan usage Home's Usage left shows.
 * The desktop shell finds each provider's own sign-in on this machine (Claude Code, Codex, the
 * Cursor app, OpenCode). Codex's and Claude Code's sign-in files are read with no click; the macOS
 * Keychain, Cursor and OpenCode wait for a row's Connect. A row then turns its provider on or off,
 * and Cursor and OpenCode take a pasted key when no sign-in is found. No credential reaches this
 * pane.
 *
 * Providers above it may know a provider is connected when this host has nothing to read: a Claude
 * Code or Codex sign-in an isolated profile may not read, or an OpenCode Go key kept in the Pi host's
 * vault, which this pane never reads. Such a row says Connected, with no limits, never
 * "Not signed in".
 */
import type { ApiProviderKey } from '@adea-ai/api-client'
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
import { For, Show, createSignal, onSettled } from 'solid-js'

import {
  formatUsageBalance,
  tightestUsageWindow,
  type UsageLimitAccount,
  type UsageLimitProvider,
  type UsageLimitWindow,
  type UsageLimitsService,
} from './platform'
import { focusWithAttentionOnMount } from './focus-attention'
import { ProviderMark } from './provider-mark'

const MARKS: Record<UsageLimitProvider, string> = {
  claude: 'anthropic',
  codex: 'openai',
  antigravity: 'antigravity',
  cursor: 'cursor',
  opencode: 'opencode',
  minimax: 'minimax',
  deepseek: 'deepseek',
  openrouter: 'openrouter',
  moonshot: 'moonshot',
  kilo: 'kilo',
}

const KEY_LABELS: Partial<Record<UsageLimitProvider, string>> = {
  cursor: 'cursor.com session cookie',
  opencode: 'OpenCode API key',
  minimax: 'MiniMax API key',
  deepseek: 'DeepSeek API key',
  openrouter: 'OpenRouter API key',
  moonshot: 'Moonshot API key',
  kilo: 'Kilo API key',
}

/**
 * The usage providers the Providers list shows as connected: a signed-in Claude Code, Codex or
 * OpenCode, and an OpenCode key. An API key for Anthropic or OpenAI is not a subscription, so it
 * has no plan usage and does not count.
 */
export function usageConnectedElsewhere(
  harnesses: readonly ConnectableHarness[] | undefined,
  keys: readonly ApiProviderKey[]
): ReadonlySet<UsageLimitProvider> {
  const found = new Set<UsageLimitProvider>()
  const signedIn = (harnessId: string) =>
    harnesses?.some((harness) => harness.harnessId === harnessId && harness.auth === 'ready')
  if (signedIn('claude-code')) found.add('claude')
  if (signedIn('codex')) found.add('codex')
  if (signedIn('antigravity')) found.add('antigravity')
  if (signedIn('kilo')) found.add('kilo')
  const hasActiveKey = (ids: readonly string[]) =>
    keys.some((key) => ids.includes(key.provider) && key.status === 'active')
  if (signedIn('opencode') || hasActiveKey(['opencode-go', 'opencode'])) found.add('opencode')
  if (hasActiveKey(['minimax', 'minimax-cn'])) found.add('minimax')
  if (hasActiveKey(['deepseek'])) found.add('deepseek')
  if (hasActiveKey(['openrouter'])) found.add('openrouter')
  if (hasActiveKey(['moonshotai', 'moonshotai-cn', 'kimi-coding'])) found.add('moonshot')
  return found
}

/** A row Providers shows as connected while this host found nothing it may read. */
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

/**
 * A window the provider reports as used up, still before its reset: the account is limited until
 * the last such reset (adea#403). Without a reset it is limited for an unknown time.
 */
export function usageLimitReached(
  account: UsageLimitAccount,
  now = Date.now()
): Readonly<{ until?: string }> | undefined {
  if (account.state !== 'ok' && !account.stale) return undefined
  const spent = account.windows.filter(
    (window) => window.usedPercent >= 100 && (!window.resetsAt || Date.parse(window.resetsAt) > now)
  )
  if (spent.length === 0) return undefined
  if (spent.some((window) => !window.resetsAt)) return {}
  const until = spent
    .map((window) => window.resetsAt!)
    .toSorted((left, right) => Date.parse(left) - Date.parse(right))
    .at(-1)
  return until ? { until } : {}
}

const resetTime = (at: string) =>
  new Date(at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })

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
      ...leadingTightest(account.windows).map(
        (window) => `${window.label} ${Math.round(100 - window.usedPercent)}% left`
      ),
      ...(account.stale && account.message ? [account.message] : []),
    ].join(' · ')}`
  }
  if (account.state === 'off')
    return account.needsConsent ? account.source : `${account.source} · Off`
  // Read, but the provider reported no window and no balance: unknown, never "unlimited".
  if (account.state === 'ok' && !account.message) return `${plan}No limits reported`
  return `${plan}${account.message ?? account.source}`
}

const ageText = (at: string | undefined, now: number): string | undefined => {
  if (!at) return undefined
  const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000))
  if (!Number.isFinite(minutes)) return undefined
  if (minutes < 1) return 'Read just now'
  if (minutes < 60) return `Read ${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `Read ${hours} h ago` : `Read ${Math.round(hours / 24)} days ago`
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
  if (account.windows.length === 0) return unverified
  const tightest = tightestUsageWindow(account.windows)
  const reached = usageLimitReached(account, now)
  const resets = reached
    ? reached.until
      ? `Limited until ${resetTime(reached.until)}`
      : 'Limited, no reset time reported'
    : tightest?.resetsAt && Date.parse(tightest.resetsAt) > now
      ? `${tightest.label} resets ${resetTime(tightest.resetsAt)}`
      : undefined
  const source =
    account.basis === 'session_log'
      ? 'From the last session log'
      : account.basis === 'provider'
        ? `Reported by ${account.label}`
        : undefined
  const parts = [resets, ageText(account.fetchedAt, now), source, unverified].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : undefined
}

/** One row per account: the machine's own sign-in by provider, an isolated one by its id. */
const rowKey = (account: UsageLimitAccount) =>
  account.profileId ? `${account.provider}:${account.profileId}` : account.provider

export function UsageLimitsPane(props: {
  service: UsageLimitsService
  /** Providers the Providers list shows as connected (see `usageConnectedElsewhere`). */
  connectedElsewhere?: ReadonlySet<UsageLimitProvider>
}) {
  const [accounts, setAccounts] = createSignal<readonly UsageLimitAccount[]>()
  const [busy, setBusy] = createSignal<string>()
  const [error, setError] = createSignal<string>()
  // A sign-in or change that failed is a toast; the rows keep their place.
  createNoticeToast(error, { key: 'usage-limits-error' })
  // A list that could not be read: the section says so in place of the rows.
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [keyFor, setKeyFor] = createSignal<UsageLimitProvider>()
  const [key, setKey] = createSignal('')

  onSettled(() => {
    void props.service
      .read()
      .then(setAccounts)
      .catch(() => setLoadFailed(true))
  })

  const [renewing, setRenewing] = createSignal<UsageLimitProvider>()
  const renew = async (account: UsageLimitAccount) => {
    const run = props.service.renew
    if (!run || renewing()) return
    setRenewing(account.provider)
    setError(undefined)
    try {
      setAccounts(await run(account.provider))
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
    setBusy(profileId ? `${provider}:${profileId}` : provider)
    setError(undefined)
    try {
      setAccounts(
        await (profileId
          ? props.service.connect(provider, connected, undefined, profileId)
          : props.service.connect(provider, connected, pasted))
      )
      return true
    } catch {
      setError('That change could not be saved.')
      return false
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <SettingsSection
      title="Usage limits"
      help="Plan usage left on Home, read from each tool's own sign-in on this Mac."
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
        <For each={accounts()}>
          {(account) => (
            <>
              <div
                data-slot="usage-limit-row"
                data-provider={account.provider}
                data-profile-id={account.profileId}
                class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4"
              >
                <div class="flex min-w-0 flex-auto items-center gap-3">
                  <span class="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
                    <ProviderMark
                      providerId={MARKS[account.provider]}
                      name={account.label}
                      class="size-4"
                    />
                  </span>
                  <div class="flex min-w-0 flex-auto flex-col gap-1">
                    <span class="truncate text-sm font-medium">
                      {account.label}
                      <Show when={account.profileLabel}>
                        {(name) => <span class="text-muted-foreground"> · {name()}</span>}
                      </Show>
                    </span>
                    <span
                      class="text-sm text-pretty text-muted-foreground contain-inline-size"
                      title={
                        account.fetchedAt
                          ? `Read ${new Date(account.fetchedAt).toLocaleString()}`
                          : undefined
                      }
                    >
                      {usageLimitSummary(account, props.connectedElsewhere)}
                    </span>
                    <Show when={usageLimitDetail(account)}>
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
                        (account.state === 'ok' || account.stale) &&
                        tightestUsageWindow(account.windows)
                      }
                    >
                      {(window) => (
                        <Progress
                          class="max-w-56"
                          aria-label={`${account.label} ${window().label} left`}
                          hideValue
                          value={100 - window().usedPercent}
                        />
                      )}
                    </Show>
                  </div>
                </div>
                <div class="ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
                  <Show
                    when={
                      props.service.renew &&
                      !account.profileId &&
                      !connectedOnly(account, props.connectedElsewhere) &&
                      account.renew
                    }
                  >
                    {(kind) => (
                      <Button
                        size="sm"
                        variant="outline"
                        data-usage-renew={account.provider}
                        disabled={renewing() !== undefined}
                        title={
                          kind() === 'renew'
                            ? `${account.label} renews its sign-in by itself`
                            : `Opens the ${account.label} sign-in in your browser`
                        }
                        onClick={() => void renew(account)}
                      >
                        <Show when={renewing() === account.provider}>
                          <Spinner size="inline" label={false} />
                        </Show>
                        {kind() === 'renew' ? 'Renew sign-in' : 'Sign in'}
                      </Button>
                    )}
                  </Show>
                  <Show
                    when={
                      account.acceptsKey &&
                      (!account.detected ||
                        account.hasKey ||
                        account.state === 'expired' ||
                        account.state === 'error')
                    }
                  >
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setKey('')
                        setKeyFor(keyFor() === account.provider ? undefined : account.provider)
                      }}
                    >
                      {account.hasKey ? 'Change key' : 'Add key'}
                    </Button>
                  </Show>
                  <Show
                    when={account.detected}
                    fallback={
                      <Show
                        when={connectedOnly(account, props.connectedElsewhere)}
                        fallback={
                          <Show when={!account.acceptsKey && !account.renew}>
                            <span class="text-sm text-muted-foreground">Not signed in</span>
                          </Show>
                        }
                      >
                        <Badge variant="success" data-usage-connected={account.provider}>
                          Connected
                        </Badge>
                      </Show>
                    }
                  >
                    <Show
                      when={!account.needsConsent || account.connected}
                      fallback={
                        <Button
                          size="sm"
                          disabled={busy() === rowKey(account)}
                          onClick={() =>
                            void change(account.provider, true, undefined, account.profileId)
                          }
                        >
                          Connect
                        </Button>
                      }
                    >
                      <Switch
                        aria-label={`Show ${account.label}${account.profileLabel ? ` (${account.profileLabel})` : ''} on Home`}
                        checked={account.connected}
                        disabled={busy() === rowKey(account)}
                        onChange={(checked: boolean) =>
                          void change(account.provider, checked, undefined, account.profileId)
                        }
                      />
                    </Show>
                  </Show>
                </div>
              </div>
              <Show when={keyFor() === account.provider}>
                <form
                  aria-label={`${account.label} key`}
                  autocomplete="off"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void change(account.provider, true, key()).then((done) => {
                      if (done) {
                        setKey('')
                        setKeyFor(undefined)
                      }
                    })
                  }}
                >
                  <SettingsRow orientation="vertical" label={KEY_LABELS[account.provider] ?? 'Key'}>
                    <div class="flex items-center gap-2">
                      <Input
                        ref={focusWithAttentionOnMount}
                        class="min-w-0 flex-1"
                        type="password"
                        aria-label={KEY_LABELS[account.provider] ?? 'Key'}
                        autocomplete="new-password"
                        spellcheck={false}
                        maxlength={8192}
                        value={key()}
                        onInput={(event) => setKey(event.currentTarget.value)}
                      />
                      <Button type="submit" disabled={!key().trim() || busy() === account.provider}>
                        Save
                      </Button>
                      <Show when={account.hasKey}>
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() =>
                            void change(account.provider, account.connected, null).then(
                              (done) => done && setKeyFor(undefined)
                            )
                          }
                        >
                          Remove
                        </Button>
                      </Show>
                      <Button type="button" variant="ghost" onClick={() => setKeyFor(undefined)}>
                        Cancel
                      </Button>
                    </div>
                  </SettingsRow>
                </form>
              </Show>
            </>
          )}
        </For>
      </Show>
    </SettingsSection>
  )
}
