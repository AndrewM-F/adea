// Connect an agent that already lives with a provider (#387): a Grok Bot or an OpenAI dot, from
// that provider's card on the Agents page. There is no picker: the card names the provider, so
// the link is made at once and the sheet opens on the provider's own setup, followed as it is. For Grok, Adea's connector (URL and a token shown
// once) goes into Grok and the Bot's routine webhook comes back here. For a dot, Adea is added to
// ChatGPT as a plugin that signs in with the connection key, and the dot subscribes to Adea's
// messages. Either way the link reads connected only after the agent answered a check through
// Adea. Providers that cannot be reached yet say why, in one line.
import type { AgentSummary } from '@adea-ai/types'
import type { ApiExternalAgentConnected, ApiExternalAgentLink } from '@adea-ai/api-client'
import { Check, Copy } from '@lucide/solid'
import {
  createEffect,
  createSignal,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from 'solid-js'

import { createNoticeToast, notifyError, notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { createCopyFeedback } from '@adea-ai/ui/lib/clipboard'

import { EXTERNAL_PROVIDER_LABELS, externalDeliveryText } from './external-agent-labels'
import { keepFocus } from './keep-focus'
import { KEYRING_REFUSED } from './keyring-refused'

/** What the Agents view hands the sheet: this machine's link routes. */
export type ExternalAgentService = Readonly<{
  connect: (
    input: Readonly<{ provider: ApiExternalAgentLink['provider']; label: string }>
  ) => Promise<ApiExternalAgentConnected>
  saveWebhook: (
    agentId: string,
    webhook: Readonly<{ url: string; key: string }>
  ) => Promise<ApiExternalAgentLink>
  link: (agentId: string) => Promise<ApiExternalAgentLink>
  ping: (agentId: string) => Promise<ApiExternalAgentLink>
  /** Takes back a link whose setup was not finished, with the agent it made. */
  remove: (agentId: string) => Promise<unknown>
  /** Set while nobody is signed in: the agent answers through ADEA, so Connect offers this. */
  signIn?: () => void
}>

const PING_POLL_MS = 3_000

/** What to ask the dot in its chat, once Adea is added as a plugin. */
export const DOT_SUBSCRIBE_PROMPT =
  'Subscribe to new ADEA messages (adea.message.created). For each one, answer the text and ' +
  'send your answer with the ADEA reply tool, passing its claim.'

function CopyField(props: { label: string; value: string }) {
  const { copied, copy } = createCopyFeedback()
  return (
    <FormField label={props.label}>
      <div class="flex min-w-0 items-center gap-1.5">
        <Input readonly value={props.value} class="min-w-0 flex-1" />
        <ActionButton
          type="button"
          variant="outline"
          size="icon-sm"
          // The tick is all there is to see: the name says it too.
          aria-label={`${copied() ? 'Copied' : 'Copy'} ${props.label}`}
          tooltip={copied() ? 'Copied' : 'Copy'}
          onClick={() => void copy(props.value)}
        >
          <Show when={copied()} fallback={<Copy aria-hidden="true" />}>
            <Check aria-hidden="true" />
          </Show>
        </ActionButton>
      </div>
    </FormField>
  )
}

const errorCode = (cause: unknown): unknown =>
  typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined

function connectNotice(cause: unknown): string {
  const code = errorCode(cause)
  if (code === 'sign_in_required') return 'Sign in to ADEA first: the agent answers through ADEA.'
  if (code === 'external_agent_limit' || code === 'agent_limit_reached')
    return 'Too many agents are connected. Unlink one and try again.'
  if (code === 'credential_store_unavailable') return KEYRING_REFUSED
  return 'The agent could not be connected. Try again.'
}

/** What a link still being checked waits for, or why it waits for nothing. */
const waiting = (link: ApiExternalAgentLink) => {
  if (link.state === 'revoked') return 'This agent was unlinked. Connect it again.'
  if (link.checkFailure)
    return externalDeliveryText({
      messageId: null,
      state: 'failed',
      failureCode: link.checkFailure,
      late: false,
    })
  if (link.provider !== 'openai_dot')
    return 'Waiting for the Bot to answer a check. If Grok asks to approve the reply tool, approve it.'
  return link.webhookSet
    ? 'Waiting for the dot to answer a check. If ChatGPT asks to approve the reply tool, approve it.'
    : 'Waiting for the dot to subscribe to ADEA messages.'
}

export function ExternalAgentConnectDialog(props: {
  open: boolean
  service: ExternalAgentService
  /** The provider whose card's Connect opened the sheet: it is linked as soon as the sheet opens. */
  provider: ApiExternalAgentLink['provider']
  onClose: () => void
  /** The agent was made (pending): the roster should show it. */
  onConnected: (agent: AgentSummary) => void
  onOpenChat: (agentId: string) => void
}) {
  type Step =
    | Readonly<{ kind: 'connecting' }>
    | Readonly<{ kind: 'setup'; connected: ApiExternalAgentConnected }>
    | Readonly<{
        kind: 'checking'
        connected: ApiExternalAgentConnected
        link: ApiExternalAgentLink
      }>
  const [step, setStep] = createSignal<Step>({ kind: 'connecting' })
  // Each step takes the last one's buttons away.
  const [content, setContent] = createSignal<HTMLElement>()
  createEffect(content, (element) =>
    element ? keepFocus(element, () => element.querySelector('input, button')) : undefined
  )
  const checking = () => {
    const current = step()
    return current.kind === 'checking' ? current : undefined
  }
  // The links of the workspace the sheet was opened in, whatever the window shows later.
  const service = untrack(() => props.service)
  const provider = untrack(() => props.provider)
  const name = EXTERNAL_PROVIDER_LABELS[provider]
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  createNoticeToast(error, { key: 'external-agent-connect-error' })
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  /** Counts what is looked at: an answer to an earlier look says nothing. */
  let looking = 0
  const stopPolling = () => {
    looking += 1
    if (timer) clearTimeout(timer)
    timer = undefined
  }
  onCleanup(() => {
    closed = true
    stopPolling()
  })

  // The link Connect made while its setup is not done: closing the sheet then removes it, so a
  // card's Connect never leaves a half-made agent behind. Once the setup is handed over (Check
  // connection), the link is the person's and stays.
  let unfinished: string | undefined
  const close = () => {
    stopPolling()
    setError(null)
    if (unfinished) void service.remove(unfinished).catch(() => undefined)
    unfinished = undefined
    props.onClose()
  }
  const setupDone = () => {
    unfinished = undefined
  }

  // The card already chose the provider: make the link (named as the provider, renamed later in
  // Customize) and go straight to its setup. A failure is a toast and the sheet closes.
  onSettled(() => {
    const signIn = service.signIn
    if (signIn) {
      notifyInfo(`Connecting ${name} needs an ADEA account.`, {
        key: 'external-agent-connect-error',
        action: () => (
          <Button type="button" variant="outline" size="xs" onClick={() => signIn()}>
            Sign in
          </Button>
        ),
      })
      props.onClose()
      return
    }
    let live = true
    void service
      .connect({ provider, label: name })
      .then((connected) => {
        if (!live) {
          // The sheet closed while the link was being made: take it back.
          void service.remove(connected.agent.id).catch(() => undefined)
          return
        }
        unfinished = connected.agent.id
        props.onConnected(connected.agent)
        setStep({ kind: 'setup', connected })
      })
      .catch((cause: unknown) => {
        if (!live) return
        notifyError(connectNotice(cause), { key: 'external-agent-connect-error' })
        props.onClose()
      })
    return () => {
      live = false
    }
  })

  /** Shows the link as it is, and looks at it again until the agent answered. */
  const watch = (connected: ApiExternalAgentConnected, link: ApiExternalAgentLink) => {
    stopPolling()
    if (closed) return
    setStep({ kind: 'checking', connected, link })
    if (link.state !== 'pending') return
    const mine = looking
    timer = setTimeout(() => {
      void service
        .link(connected.agent.id)
        .catch(() => link)
        .then((next) => {
          if (mine === looking) watch(connected, next)
        })
    }, PING_POLL_MS)
  }

  const checkAgain = async (connected: ApiExternalAgentConnected) => {
    if (busy()) return
    setBusy(true)
    setError(null)
    try {
      watch(connected, await service.ping(connected.agent.id))
    } catch {
      setError('The check could not be sent. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      open={props.open}
      onClose={close}
      title={`Connect ${name}`}
      description="Chat with an agent you already have, where it lives."
      class="max-w-lg"
      size="fit"
    >
      <div ref={setContent} class="flex flex-col gap-4">
        <Switch>
          <Match when={step().kind === 'connecting'}>
            <p class="flex items-center gap-2 text-sm" role="status">
              <Spinner size="inline" label={false} />
              Setting up {name}…
            </p>
          </Match>
          <Match when={step().kind === 'setup' && step()} keyed>
            {(current) => {
              const connected = (current as Extract<Step, { kind: 'setup' }>).connected
              if (connected.link.provider === 'openai_dot')
                return (
                  <div class="flex flex-col gap-4">
                    <ol class="flex list-decimal flex-col gap-1 pl-5 text-sm">
                      <li>
                        In ChatGPT on the web, add a custom plugin with this URL and OAuth sign-in.
                      </li>
                      <li>
                        When ADEA’s sign-in page opens, paste the connection key. It is shown only
                        now.
                      </li>
                      <li>In your dot’s chat, ask it the line below.</li>
                    </ol>
                    <CopyField label="Plugin URL" value={connected.connector.url} />
                    <CopyField label="Connection key" value={connected.connector.token} />
                    <CopyField label="Ask your dot" value={DOT_SUBSCRIBE_PROMPT} />
                    <p class="text-xs text-muted-foreground">
                      This computer sends each message straight to the dot, signed with the key
                      ChatGPT gave ADEA. ADEA’s server never sees the message.
                    </p>
                    <div class="flex justify-end gap-2">
                      <Button type="button" variant="ghost" onClick={close}>
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        onClick={() => {
                          setupDone()
                          watch(connected, connected.link)
                        }}
                      >
                        Check connection
                      </Button>
                    </div>
                  </div>
                )
              return (
                <form
                  class="flex flex-col gap-4"
                  onSubmit={async (event) => {
                    event.preventDefault()
                    const form = new FormData(event.currentTarget)
                    const url = String(form.get('url') ?? '').trim()
                    const key = String(form.get('key') ?? '').trim()
                    if (busy()) return
                    setBusy(true)
                    setError(null)
                    try {
                      const link = await service.saveWebhook(connected.agent.id, {
                        url,
                        key,
                      })
                      setupDone()
                      watch(connected, link)
                    } catch (cause) {
                      if (errorCode(cause) === 'credential_store_unavailable')
                        setError(KEYRING_REFUSED)
                      else setError('Check the webhook URL (https) and key, then try again.')
                    } finally {
                      setBusy(false)
                    }
                  }}
                >
                  <ol class="flex list-decimal flex-col gap-1 pl-5 text-sm">
                    <li>
                      In Grok, add a custom connector: Remote HTTPS, this URL, and the header below.
                      The token is shown only now.
                    </li>
                    <li>
                      On the Bot you want here, add a routine with a Webhook trigger and the
                      instruction: answer the message in the body, then reply through ADEA.
                    </li>
                    <li>Paste the routine’s webhook URL and key below.</li>
                  </ol>
                  <CopyField label="Connector URL" value={connected.connector.url} />
                  <CopyField
                    label="Authorization header"
                    value={`Bearer ${connected.connector.token}`}
                  />
                  <FormField label="Routine webhook URL">
                    <Input name="url" type="url" required placeholder="https://" />
                  </FormField>
                  <FormField label="Routine webhook key">
                    <Input name="key" type="password" required autocomplete="off" />
                  </FormField>
                  <p class="text-xs text-muted-foreground">
                    The key stays in this computer’s keychain. Messages pass through ADEA’s server
                    to reach you and are not stored there.
                  </p>
                  <div class="flex justify-end gap-2">
                    <Button type="button" variant="ghost" onClick={close}>
                      Cancel
                    </Button>
                    <Button type="submit" disabled={busy()}>
                      <Show when={busy()}>
                        <Spinner size="inline" label={false} />
                      </Show>
                      Check connection
                    </Button>
                  </div>
                </form>
              )
            }}
          </Match>
          {/* Not keyed: each look at the link updates the words, and the buttons stay. */}
          <Match when={checking()}>
            {(current) => (
              <div class="flex flex-col gap-4">
                {/* One status through every check, so a screen reader hears the answer arrive. */}
                <p class="flex items-center gap-2 text-sm" role="status">
                  <Show when={current().link.state === 'pending' && !current().link.checkFailure}>
                    <Spinner size="inline" label={false} />
                  </Show>
                  {current().link.state === 'ready'
                    ? `Connected. The ${
                        current().link.provider === 'openai_dot' ? 'dot' : 'Bot'
                      } answered through ADEA.`
                    : waiting(current().link)}
                </p>
                <div class="flex justify-end gap-2">
                  <Show
                    when={
                      current().link.state === 'pending' &&
                      current().link.checkFailure &&
                      current().link.provider === 'grok_bot'
                    }
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        stopPolling()
                        setStep({ kind: 'setup', connected: current().connected })
                      }}
                    >
                      Change webhook
                    </Button>
                  </Show>
                  <Show when={current().link.state === 'pending' && current().link.webhookSet}>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void checkAgain(current().connected)}
                    >
                      Check again
                    </Button>
                  </Show>
                  <Button
                    type="button"
                    onClick={() => {
                      const agentId = current().connected.agent.id
                      close()
                      props.onOpenChat(agentId)
                    }}
                  >
                    Open chat
                  </Button>
                </div>
              </div>
            )}
          </Match>
        </Switch>
      </div>
    </ModalDialog>
  )
}
