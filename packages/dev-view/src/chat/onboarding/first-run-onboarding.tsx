import type { HarnessInstallStatus } from '@adea-ai/types/dev-runtime'
import { For, Show, createEffect, createMemo, createSignal } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

import type {
  FirstRunActionKind,
  FirstRunFacts,
  FirstRunHarness,
  FirstRunConversation,
} from './index'
import { createFirstRunController, projectFirstRun } from './index'
import { ChatRuntimeError } from '../model/commands'
import { createHarnessInstallController } from '../../harness-install'
import { gitButlerOfferOpen } from '../../gitbutler/offer-open'
import { createFocusKeeper } from '../../focus-return'
import { HarnessInstallDialog } from '../../harness-install-picker'
import './onboarding.css'
import { Button } from '@adea-ai/ui/components/ui/button'
import { MessageComposer } from '@adea-ai/ui/components/conversation'
import { Heading } from '@adea-ai/ui/components/ui/typography'

export type FirstRunOnboardingProps = Readonly<{
  facts: FirstRunFacts
  /** Keep an open picker dismissible, but suspend launch and install actions during refresh. */
  refreshing?: boolean
  port: Readonly<{
    installHarness(harnessId: string): Promise<HarnessInstallStatus>
    harnessInstallStatus(harnessId: string): Promise<HarnessInstallStatus>
    createConversation(request: {
      prompt: string
      idempotencyKey: string
    }): Promise<FirstRunConversation>
  }>
  onAction(kind: Exclude<FirstRunActionKind, 'install_harness' | 'start'>): void | Promise<void>
  /** A harness finished installing; the owner re-reads its facts so the launch can name it. */
  onHarnessInstalled?(status: HarnessInstallStatus): void
  onConversation(conversation: FirstRunConversation): void
}>

/** The first-run surface consumes entitlement and identity truth from its
 * owner. It exposes no harness, model, or runtime configuration controls. */
export function FirstRunOnboarding(props: FirstRunOnboardingProps): JSX.Element {
  const [prompt, setPrompt] = createSignal('')
  const [harness, setHarness] = createSignal<FirstRunHarness | undefined>()
  const [installed, setInstalled] = createSignal<ReadonlySet<string>>(new Set())
  const [picking, setPicking] = createSignal(false)
  const installPorts = new Map<string, FirstRunOnboardingProps['port']>()
  const installer = createHarnessInstallController(
    {
      install: (id) => {
        const port = props.port
        installPorts.set(id, port)
        return port.installHarness(id)
      },
      status: (id) => {
        const port = installPorts.get(id)
        if (!port) throw new Error('First-run install was not started')
        return port.harnessInstallStatus(id)
      },
    },
    {
      onReady: (status) => {
        if (installPorts.get(status.harnessId) !== props.port) return
        setInstalled((current) => new Set([...current, status.harnessId]))
        setHarness({ state: 'ready' })
        setPicking(false)
        props.onHarnessInstalled?.(status)
      },
    }
  )
  const [authRequired, setAuthRequired] = createSignal(false)
  const [pending, setPending] = createSignal(false)
  const [notice, setNotice] = createSignal<string>()
  createNoticeToast(notice, { key: 'first-run-onboarding-error' })
  const facts = createMemo<FirstRunFacts>(() => ({
    ...props.facts,
    authRequired: authRequired() || props.facts.authRequired === true,
    harness: harness() ?? props.facts.harness,
  }))
  const state = createMemo(() => projectFirstRun(facts()))
  // No harness on this device: the picker opens by itself, once. Not now closes it, and Choose a
  // harness opens it again. It waits while the GitButler offer is open, so it never covers it.
  let offered = false
  createEffect(
    () => facts().harness.state === 'none' && !gitButlerOfferOpen(),
    (ready) => {
      if (!ready || offered) return
      offered = true
      setPicking(true)
    }
  )
  const controller = createFirstRunController({
    createConversation: (request) => props.port.createConversation(request),
  })

  const act = async (kind: FirstRunActionKind) => {
    if (pending() || props.refreshing) return
    setNotice(undefined)
    if (kind === 'install_harness') {
      setPicking(true)
      return
    }
    if (kind === 'start') {
      const onConversation = props.onConversation
      setPending(true)
      try {
        onConversation(await controller.start(prompt(), facts()))
      } catch (error) {
        if (error instanceof ChatRuntimeError && error.code === 'auth_required')
          setAuthRequired(true)
        else setNotice('Couldn’t start. Try again.')
      } finally {
        setPending(false)
      }
      return
    }
    setPending(true)
    try {
      await props.onAction(kind)
      if (kind === 'sign_in') setAuthRequired(false)
    } catch {
      setNotice('That step could not complete. Try again.')
    } finally {
      setPending(false)
    }
  }

  const composing = () => state().stage === 'compose'
  const startLabel = () =>
    state().actions.find((entry) => entry.kind === 'start')?.label ?? 'Start conversation'

  // Starting and refreshing disable or replace the field and the step's buttons. Keyboard focus comes
  // back to them, or goes to what the next step asks for.
  let surface: HTMLElement | undefined
  const place = createFocusKeeper(() =>
    surface?.querySelector<HTMLElement>('textarea, .dev-onboarding__actions button')?.focus()
  )
  createEffect(
    () => ({ working: pending() || props.refreshing === true, changed: state() }),
    ({ working }) => place.settle(working)
  )

  // Laid out like Agent view's new conversation: a title over a centered composer, no card.
  return (
    <main
      ref={(element) => {
        surface = element
        place.watch(element)
      }}
      class="dev-onboarding"
      aria-busy={pending() || state().busy || props.refreshing ? 'true' : 'false'}
    >
      <Show when={!props.refreshing}>
        <section class="dev-onboarding__content" aria-labelledby="dev-onboarding-title">
          <Heading as="h1" size="title" id="dev-onboarding-title" class="text-center">
            {state().heading}
          </Heading>
          <Show when={state().message}>
            <p class="dev-onboarding__message">{state().message}</p>
          </Show>
          <Show
            when={composing()}
            fallback={
              <Show when={state().actions.length > 0}>
                <div class="dev-onboarding__actions">
                  <For each={state().actions}>
                    {(action) => (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={pending()}
                        onClick={() => void act(action.kind)}
                      >
                        {action.label}
                      </Button>
                    )}
                  </For>
                </div>
              </Show>
            }
          >
            <div class="dev-onboarding__composer">
              <MessageComposer
                value={prompt()}
                onValueChange={setPrompt}
                onSubmit={() => act('start')}
                inputRef={(element) => queueMicrotask(() => element.focus())}
                inputId="dev-onboarding-prompt"
                inputLabel="Your first message"
                placeholder="Message your agent…"
                submitLabel={startLabel()}
                disabled={pending()}
              />
            </div>
          </Show>
        </section>
      </Show>
      <HarnessInstallDialog
        open={picking() && !gitButlerOfferOpen()}
        onOpenChange={setPicking}
        noHarness
        controller={installer}
        refreshing={props.refreshing === true}
        installed={installed()}
      />
    </main>
  )
}
