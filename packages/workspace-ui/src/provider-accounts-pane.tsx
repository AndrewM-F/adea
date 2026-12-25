/*
 * Settings › Machines › Providers › Accounts (adea#403): separate subscription sign-ins a harness
 * can run under, beside the machine's own ("System sign-in", which stays the default and is never
 * changed here). Each account is a folder ADEA keeps for the harness's own CLI; Sign in opens that
 * tool's browser sign-in, and Remove has the tool sign out there and deletes the folder. A new
 * thread picks the account it runs under; a running session keeps the one it started with.
 *
 * "Same account" is said only when the provider's own account ids match (read on the host), never
 * from a name or an email, so a second sign-in to one account is shown and counted once.
 */
import { focusWhenDrawn, keepFocus } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast, notify } from '@adea-ai/app-ui/lib/notify'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { For, Show, createSignal, flush, onCleanup, onSettled } from 'solid-js'

import { focusWithAttentionOnMount } from './focus-attention'
import { HarnessMark, harnessDisplayName } from './harness-mark'
import type { ProviderProfile, ProviderProfileFamily, ProviderProfilesService } from './platform'

/** The row's one line: sign-in state, then what the provider's ids say about the account. */
export function providerAccountSummary(
  profile: ProviderProfile,
  profiles: readonly ProviderProfile[]
): string {
  if (!profile.signedIn) return 'Signed out'
  const parts = ['Signed in']
  if (profile.sameAsSystemDefault) parts.push('same account as your system sign-in')
  else if (profile.sameAsProfileId) {
    const other = profiles.find((entry) => entry.id === profile.sameAsProfileId)
    parts.push(other ? `same account as ${other.label}` : 'same account as another profile')
  } else if (profile.identity === 'unverified') parts.push('account not verified')
  if (profile.activeRuns > 0)
    parts.push(
      profile.activeRuns === 1 ? '1 session running' : `${profile.activeRuns} sessions running`
    )
  return parts.join(' · ')
}

/** An account row's button, for focus after its confirmation closes. */
const rowButton = (id: string, action: 'remove' | 'confirm') =>
  document.querySelector<HTMLElement>(`[data-profile-id="${id}"] [data-account-action="${action}"]`)

export function ProviderAccountsPane(props: { service: ProviderProfilesService }) {
  const [families, setFamilies] = createSignal<readonly ProviderProfileFamily[]>()
  const [unread, setUnread] = createSignal(false)
  const [profiles, setProfiles] = createSignal<readonly ProviderProfile[]>([])
  const [busy, setBusy] = createSignal<string>()
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'provider-account-error' })
  let closed = false
  onCleanup(() => {
    closed = true
  })
  const [adding, setAdding] = createSignal(false)
  const [family, setFamily] = createSignal<ProviderProfileFamily>('claude-code')
  const [label, setLabel] = createSignal('')
  const [confirming, setConfirming] = createSignal<string>()

  onSettled(() => {
    void props.service
      .list()
      .then((reply) => {
        setFamilies(reply.families)
        setProfiles(reply.profiles)
        if (reply.families[0]) setFamily(reply.families[0])
      })
      .catch(() => {
        setFamilies([])
        setUnread(true)
        setError('Provider accounts are unavailable.')
      })
  })

  let addButton: HTMLButtonElement | undefined
  const run = async (key: string, change: () => Promise<readonly ProviderProfile[]>) => {
    const restoreFocus = keepFocus(() => addButton)
    setBusy(key)
    setError(undefined)
    try {
      setProfiles(await change())
      return true
    } catch (failure) {
      const text =
        failure instanceof Error && failure.message ? failure.message : 'That did not finish.'
      // A browser sign-in can end long after Settings closed.
      if (closed) notify('error', text)
      else setError(text)
      // Often the list is behind: an account changed in another window.
      await props.service.list().then(
        (reply) => setProfiles(reply.profiles),
        () => undefined
      )
      return false
    } finally {
      setBusy(undefined)
      restoreFocus()
    }
  }

  /** Whether this account's browser sign-in is open; its button then cancels it. */
  const signingIn = (profile: ProviderProfile) => busy() === `sign-in:${profile.id}`
  const signInAction = (profile: ProviderProfile) =>
    signingIn(profile) ? 'Cancel sign-in' : profile.signedIn ? 'Sign in again' : 'Sign in'

  let form: HTMLFormElement | undefined
  /** Closes the form; focus goes back to Add account, not to the whole Settings window. */
  const closeForm = () => {
    const focused = form?.contains(document.activeElement)
    setAdding(false)
    flush()
    if (focused) addButton?.focus()
  }

  return (
    <SettingsSection
      title="Accounts"
      help="Separate sign-ins a new thread can run under. Your system sign-in stays the default."
    >
      <Show
        when={families()}
        fallback={
          <div class="p-4">
            <LoadingSkeleton label="Loading accounts" count={2} />
          </div>
        }
      >
        {(offered) => (
          <Show
            when={offered().length > 0}
            fallback={
              <p class="p-4 text-sm text-muted-foreground">
                {unread()
                  ? 'Accounts could not be loaded.'
                  : 'No harness here can keep a separate sign-in.'}
              </p>
            }
          >
            <ul
              class="divide-y divide-border"
              aria-label="Provider accounts"
              hidden={profiles().length === 0}
            >
              <For each={profiles()}>
                {(profile) => (
                  <li
                    data-slot="provider-account-row"
                    data-profile-id={profile.id}
                    class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4"
                  >
                    <div class="flex min-w-0 flex-auto items-center gap-3">
                      <span class="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted">
                        <HarnessMark
                          harnessId={profile.family}
                          name={harnessDisplayName(profile.family)}
                          class="size-4"
                        />
                      </span>
                      <div class="flex min-w-0 flex-auto flex-col gap-1">
                        <span
                          class="truncate text-sm font-medium"
                          title={`${profile.label} · ${harnessDisplayName(profile.family)}`}
                        >
                          {profile.label}
                          <span class="text-muted-foreground">
                            {' · '}
                            {harnessDisplayName(profile.family)}
                          </span>
                        </span>
                        <span class="text-sm text-pretty text-muted-foreground contain-inline-size">
                          {providerAccountSummary(profile, profiles())}
                        </span>
                      </div>
                    </div>
                    <div class="ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
                      <Show
                        when={confirming() === profile.id}
                        fallback={
                          <>
                            <Show when={profile.signedIn}>
                              <Badge variant="success">Signed in</Badge>
                            </Show>
                            <Button
                              size="sm"
                              variant="outline"
                              aria-label={`${signInAction(profile)}: ${profile.label}`}
                              disabled={busy() !== undefined && !signingIn(profile)}
                              onClick={() => {
                                if (signingIn(profile)) {
                                  void props.service
                                    .cancelSignIn(profile.id)
                                    .catch(() => setError("The sign-in couldn't be cancelled."))
                                  return
                                }
                                void run(`sign-in:${profile.id}`, () =>
                                  props.service.signIn(profile.id)
                                )
                              }}
                            >
                              <Show when={signingIn(profile)}>
                                <Spinner size="inline" label={false} />
                              </Show>
                              {signInAction(profile)}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Remove ${profile.label}`}
                              data-account-action="remove"
                              disabled={busy() !== undefined || profile.activeRuns > 0}
                              title={
                                profile.activeRuns > 0
                                  ? 'End the sessions running under this account first'
                                  : undefined
                              }
                              onClick={() => {
                                setConfirming(profile.id)
                                focusWhenDrawn(() => rowButton(profile.id, 'confirm'))
                              }}
                            >
                              Remove
                            </Button>
                          </>
                        }
                      >
                        <span class="text-sm text-muted-foreground">Sign out and remove?</span>
                        <Button
                          size="sm"
                          variant="destructive"
                          aria-label={`Remove ${profile.label} and sign out`}
                          data-account-action="confirm"
                          disabled={busy() !== undefined}
                          onClick={() =>
                            void run(`remove:${profile.id}`, () =>
                              props.service.remove(profile.id)
                            ).then(() => setConfirming(undefined))
                          }
                        >
                          <Show when={busy() === `remove:${profile.id}`}>
                            <Spinner size="inline" label={false} />
                          </Show>
                          Remove
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            setConfirming(undefined)
                            focusWhenDrawn(() => rowButton(profile.id, 'remove'))
                          }}
                        >
                          Cancel
                        </Button>
                      </Show>
                    </div>
                  </li>
                )}
              </For>
            </ul>
            <Show
              when={adding()}
              fallback={
                <div class="p-4">
                  <Button
                    ref={(element) => (addButton = element)}
                    size="sm"
                    variant="outline"
                    onClick={() => setAdding(true)}
                  >
                    Add account
                  </Button>
                </div>
              }
            >
              <form
                ref={(element) => {
                  form = element
                }}
                aria-label="Add account"
                autocomplete="off"
                onSubmit={(event) => {
                  event.preventDefault()
                  void run('add', () => props.service.add(family(), label().trim())).then(
                    (done) => {
                      if (!done) return
                      setLabel('')
                      closeForm()
                    }
                  )
                }}
              >
                <SettingsRow orientation="vertical" label="New account">
                  <div class="flex flex-wrap items-center gap-2">
                    <NativeSelect
                      aria-label="Harness"
                      size="sm"
                      value={family()}
                      options={offered().map((entry) => ({
                        value: entry,
                        label: harnessDisplayName(entry),
                      }))}
                      onChange={(event) =>
                        setFamily(event.currentTarget.value as ProviderProfileFamily)
                      }
                    />
                    <Input
                      ref={focusWithAttentionOnMount}
                      class="min-w-40 flex-1"
                      aria-label="Account name"
                      placeholder="Work, Personal…"
                      maxlength={80}
                      value={label()}
                      onInput={(event) => setLabel(event.currentTarget.value)}
                    />
                    <Button
                      type="submit"
                      size="sm"
                      disabled={!label().trim() || busy() !== undefined}
                    >
                      Add
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={closeForm}>
                      Cancel
                    </Button>
                  </div>
                </SettingsRow>
              </form>
            </Show>
          </Show>
        )}
      </Show>
    </SettingsSection>
  )
}

/**
 * Settings › Machines › Providers › After a usage limit (adea#403): one "continue" message after
 * the reset the provider reported, under the account the chat started with. Never another account.
 */
export function LimitResumeSection(props: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <SettingsSection title="After a usage limit">
      <SettingsRow
        label="Continue when the limit resets"
        description="Sends “Continue where you left off.” once, under the same account."
      >
        <Switch
          checked={props.on}
          onChange={(checked: boolean) => props.onChange(checked)}
          aria-label="Continue when the limit resets"
          children={false}
        />
      </SettingsRow>
    </SettingsSection>
  )
}
