// Settings › Machines › Providers: the subscriptions of Claude Code and Codex, and what is left of
// each plan. Signing in runs the harness's own CLI on this machine; the CLI opens the browser and
// keeps the tokens, so ADEA never sees them.
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notify } from '@adea-ai/app-ui/lib/notify'
import type { ConnectableHarness } from '@adea-ai/types/dev-runtime'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { createSignal, For, onSettled, Show } from 'solid-js'

import { signInRows, signInStatusText, type SignInRow } from './harness-sign-ins-model'
import type { UsageLimitsService, WorkspaceConnectionsService } from './platform'
import { ProviderMark } from './provider-mark'
import { UsageLimitsPane, usageConnectedElsewhere } from './usage-limits-pane'

const HELP =
  'Your own Claude and ChatGPT plans, for Claude Code and Codex sessions. Their tools keep the sign-in; ADEA never sees it.'

const NOTICE = 'harness-sign-in'

export default function HarnessSignInsPane(props: {
  connections?: WorkspaceConnectionsService
  /** Usage limits, drawn under the sign-ins they are read with. */
  usageLimits?: UsageLimitsService
}) {
  const [harnesses, setHarnesses] = createSignal<readonly ConnectableHarness[]>()
  const [signingIn, markSigningIn] = createSignal<string>()
  const setSigningIn = keepFocusWhile<string | undefined>(markSigningIn)
  const read = () => {
    void props.connections?.load().then(
      (snapshot) => setHarnesses(snapshot.connections.availableHarnesses),
      () => setHarnesses((current) => current ?? [])
    )
  }
  onSettled(() => {
    read()
    // One may be installed, or signed in to, in a terminal while this page is open.
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  })

  // Pressing it again starts over: the host ends the sign-in left open in the browser, and that
  // one's outcome is no longer the person's.
  let signIns = 0
  const signIn = async ({ provider }: SignInRow) => {
    const service = props.connections
    if (!service) return
    const attempt = ++signIns
    setSigningIn(provider.harnessId)
    try {
      const next = await service.signIn({ harnessId: provider.harnessId })
      if (attempt !== signIns) return
      setHarnesses(next.availableHarnesses)
      notify('success', `Signed in to ${provider.name}.`, { key: NOTICE })
    } catch {
      if (attempt !== signIns) return
      notify('error', `Signing in to ${provider.name} did not finish. Try again.`, { key: NOTICE })
    } finally {
      if (attempt === signIns) setSigningIn(undefined)
    }
  }

  return (
    <>
      <SettingsSection title="Subscriptions" help={HELP}>
        <Show
          when={props.connections}
          fallback={
            <EmptyDescription role="status">Manage providers in ADEA Desktop.</EmptyDescription>
          }
        >
          <p role="status" class="sr-only">
            {signingIn() ? 'Finish signing in in your browser.' : ''}
          </p>
          <Show
            when={harnesses()}
            fallback={
              <div class="p-4">
                <LoadingSkeleton label="Loading sign-ins" count={2} />
              </div>
            }
          >
            <For each={signInRows(harnesses())} keyed={({ provider }) => provider.harnessId}>
              {(row) => (
                <SignIn
                  row={row()}
                  waiting={signingIn() === row().provider.harnessId}
                  onSignIn={() => void signIn(row())}
                />
              )}
            </For>
          </Show>
        </Show>
      </SettingsSection>
      <Show when={props.usageLimits}>
        {(service) => (
          <UsageLimitsPane
            service={service()}
            connectedElsewhere={usageConnectedElsewhere(harnesses())}
          />
        )}
      </Show>
    </>
  )
}

function SignIn(props: { row: SignInRow; waiting: boolean; onSignIn: () => void }) {
  const provider = () => props.row.provider
  return (
    <div
      data-slot="provider-row"
      data-provider={provider().harnessId}
      class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4"
    >
      <div class="flex min-w-0 flex-auto items-center gap-3">
        <span class="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
          <ProviderMark
            providerId={provider().harnessId === 'codex' ? 'openai' : 'anthropic'}
            name={provider().name}
            class="size-4"
          />
        </span>
        <div class="flex min-w-0 flex-auto flex-col gap-0.5">
          <span class="truncate text-sm font-medium">{provider().name}</span>
          <span class="truncate text-sm text-muted-foreground contain-inline-size">
            {props.waiting
              ? 'Finish signing in in your browser.'
              : props.row.state === 'not_installed' || props.row.state === 'expired'
                ? signInStatusText(props.row)
                : provider().plan}
          </span>
        </div>
      </div>
      <Show when={props.row.state === 'signed_in'}>
        <Badge variant="success">Signed in</Badge>
      </Show>
      <Show when={props.row.state === 'sign_in' || props.row.state === 'expired'}>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={`Sign in to ${provider().name}`}
          onClick={() => props.onSignIn()}
        >
          <Show when={props.waiting}>
            <Spinner size="inline" label={false} />
          </Show>
          Sign in
        </Button>
      </Show>
    </div>
  )
}
