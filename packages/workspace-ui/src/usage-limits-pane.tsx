/*
 * Settings › Providers › Usage limits: the subscriptions whose plan usage Home's Usage left shows.
 * The desktop shell finds each provider's own sign-in on this machine (Claude Code, Codex, the
 * Cursor app, OpenCode); a row turns its provider on or off, Claude asks once because reading its
 * Keychain item shows a macOS prompt, and Cursor and OpenCode take a pasted key when no sign-in is
 * found. No credential reaches this pane.
 */
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { For, Show, createSignal, onSettled } from 'solid-js'

import type { UsageLimitAccount, UsageLimitProvider, UsageLimitsService } from './platform'
import { ProviderMark } from './provider-mark'

const MARKS: Record<UsageLimitProvider, string> = {
  claude: 'anthropic',
  codex: 'openai',
  cursor: 'cursor',
  opencode: 'opencode',
}

const KEY_LABELS: Partial<Record<UsageLimitProvider, string>> = {
  cursor: 'cursor.com session cookie',
  opencode: 'OpenCode API key',
}

/** The row's one line: plan and windows when read, else why not. */
export function usageLimitSummary(account: UsageLimitAccount): string {
  const plan = account.plan ? `${account.plan} · ` : ''
  if (account.state === 'ok' && account.windows.length > 0)
    return `${plan}${account.windows
      .map((window) => `${window.label} ${Math.round(100 - window.usedPercent)}% left`)
      .join(' · ')}`
  if (account.state === 'off')
    return account.needsConsent ? account.source : `${account.source} · Off`
  return `${plan}${account.message ?? account.source}`
}

export function UsageLimitsPane(props: { service: UsageLimitsService }) {
  const [accounts, setAccounts] = createSignal<readonly UsageLimitAccount[]>()
  const [busy, setBusy] = createSignal<UsageLimitProvider>()
  const [error, setError] = createSignal<string>()
  const [keyFor, setKeyFor] = createSignal<UsageLimitProvider>()
  const [key, setKey] = createSignal('')

  onSettled(() => {
    void props.service
      .read()
      .then(setAccounts)
      .catch(() => setError('Usage limits are unavailable.'))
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
    pasted?: string | null
  ) => {
    setBusy(provider)
    setError(undefined)
    try {
      setAccounts(await props.service.connect(provider, connected, pasted))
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
          <For each={[0, 1, 2, 3]}>
            {() => (
              <div class="flex items-center gap-3 p-4">
                <Skeleton class="size-8" />
                <div class="flex flex-1 flex-col gap-1.5">
                  <Skeleton class="h-3.5 w-24" />
                  <Skeleton class="h-3 w-48" />
                </div>
              </div>
            )}
          </For>
        }
      >
        <For each={accounts()}>
          {(account) => (
            <>
              <div
                data-slot="usage-limit-row"
                data-provider={account.provider}
                class="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div class="flex min-w-0 flex-1 items-center gap-3">
                  <span class="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
                    <ProviderMark
                      providerId={MARKS[account.provider]}
                      name={account.label}
                      class="size-4"
                    />
                  </span>
                  <div class="flex min-w-0 flex-1 flex-col gap-1">
                    <span class="truncate text-sm font-medium">{account.label}</span>
                    <span
                      class="truncate text-sm text-muted-foreground"
                      title={
                        account.fetchedAt
                          ? `Read ${new Date(account.fetchedAt).toLocaleString()}`
                          : undefined
                      }
                    >
                      {usageLimitSummary(account)}
                    </span>
                    <Show when={account.state === 'ok' && account.windows[0]}>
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
                <div class="flex shrink-0 items-center gap-2">
                  <Show when={props.service.renew && account.renew}>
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
                          <Spinner label={false} />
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
                      <Show when={!account.acceptsKey && !account.renew}>
                        <span class="text-sm text-muted-foreground">Not signed in</span>
                      </Show>
                    }
                  >
                    <Show
                      when={!account.needsConsent || account.connected}
                      fallback={
                        <Button
                          size="sm"
                          disabled={busy() === account.provider}
                          onClick={() => void change(account.provider, true)}
                        >
                          Connect
                        </Button>
                      }
                    >
                      <Switch
                        aria-label={`Show ${account.label} on Home`}
                        checked={account.connected}
                        disabled={busy() === account.provider}
                        onChange={(checked: boolean) => void change(account.provider, checked)}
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
      <Show when={error()}>
        {(message) => (
          <p role="alert" class="p-4 text-sm text-destructive">
            {message()}
          </p>
        )}
      </Show>
    </SettingsSection>
  )
}
