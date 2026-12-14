// Connect an agent that already lives with a provider (#387): a Grok Bot today. The provider's own
// setup is followed as it is: Adea's connector (URL and a token shown once) goes into Grok, the
// Bot's routine webhook comes back here, and the link reads connected only after the Bot answered
// a check through Adea. Providers that cannot be reached yet say why, in one line.
import type { AgentSummary } from '@adea-ai/types'
import type { ApiExternalAgentConnected, ApiExternalAgentLink } from '@adea-ai/api-client'
import { Check, Copy } from '@lucide/solid'
import { createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js'

import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'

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
  unlink: (agentId: string) => Promise<ApiExternalAgentLink>
}>

/** Who can be connected, and for those that cannot yet, the one reason. */
const PROVIDERS: readonly Readonly<{
  id: string
  name: string
  detail: string
  provider?: ApiExternalAgentLink['provider']
}>[] = [
  {
    id: 'grok_bot',
    name: 'Grok Bot',
    detail: 'Premium, Super or Ultra. Pick the Bot by giving it a webhook routine.',
    provider: 'grok_bot',
  },
  {
    id: 'openai_dot',
    name: 'OpenAI dot',
    detail: 'Not available yet: Adea does not offer ChatGPT its events yet.',
  },
  {
    id: 'meta_muse',
    name: 'Meta Muse',
    detail: 'Not available: Muse has no way for an app to message it.',
  },
  {
    id: 'claude_duet',
    name: 'Claude Duet',
    detail: 'Not available: Duet has no way for an app to message it.',
  },
]

const PING_POLL_MS = 3_000

function CopyField(props: { label: string; value: string }) {
  const [copied, setCopied] = createSignal(false)
  return (
    <FormField label={props.label}>
      <div class="flex min-w-0 items-center gap-1.5">
        <Input readonly value={props.value} class="min-w-0 flex-1" />
        <ActionButton
          type="button"
          variant="outline"
          size="icon-sm"
          aria-label={`Copy ${props.label}`}
          tooltip={copied() ? 'Copied' : 'Copy'}
          onClick={() =>
            void navigator.clipboard
              .writeText(props.value)
              .then(() => setCopied(true))
              .catch(() => setCopied(false))
          }
        >
          <Show when={copied()} fallback={<Copy aria-hidden="true" />}>
            <Check aria-hidden="true" />
          </Show>
        </ActionButton>
      </div>
    </FormField>
  )
}

function connectNotice(cause: unknown): string {
  const code =
    typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined
  if (code === 'sign_in_required') return 'Sign in to Adea first: the agent answers through Adea.'
  if (code === 'external_agent_limit' || code === 'agent_limit_reached')
    return 'Too many agents are connected. Unlink one and try again.'
  return 'The agent could not be connected. Try again.'
}

export function ExternalAgentConnectDialog(props: {
  open: boolean
  service: ExternalAgentService
  onClose: () => void
  /** The agent was made (pending): the roster should show it. */
  onConnected: (agent: AgentSummary) => void
  onOpenChat: (agentId: string) => void
}) {
  type Step =
    | Readonly<{ kind: 'pick' }>
    | Readonly<{ kind: 'setup'; connected: ApiExternalAgentConnected }>
    | Readonly<{ kind: 'checking'; agentId: string; link: ApiExternalAgentLink }>
  const [step, setStep] = createSignal<Step>({ kind: 'pick' })
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  let timer: ReturnType<typeof setInterval> | undefined
  const stopPolling = () => {
    if (timer) clearInterval(timer)
    timer = undefined
  }
  onCleanup(stopPolling)

  const close = () => {
    stopPolling()
    setStep({ kind: 'pick' })
    setError(null)
    props.onClose()
  }

  const watch = (agentId: string) => {
    stopPolling()
    timer = setInterval(() => {
      void props.service
        .link(agentId)
        .then((link) => {
          setStep({ kind: 'checking', agentId, link })
          if (link.state !== 'pending') stopPolling()
        })
        .catch(() => undefined)
    }, PING_POLL_MS)
  }

  return (
    <ModalDialog
      open={props.open}
      onClose={close}
      title="Connect an agent"
      description="Chat with an agent you already have, where it lives."
      class="max-w-lg"
      size="fit"
    >
      <div class="flex flex-col gap-4">
        <Switch>
          <Match when={step().kind === 'pick'}>
            <form
              class="flex flex-col gap-4"
              onSubmit={async (event) => {
                event.preventDefault()
                const label = String(new FormData(event.currentTarget).get('label') ?? '').trim()
                if (!label || busy()) return
                setBusy(true)
                setError(null)
                try {
                  const connected = await props.service.connect({ provider: 'grok_bot', label })
                  props.onConnected(connected.agent)
                  setStep({ kind: 'setup', connected })
                } catch (cause) {
                  setError(connectNotice(cause))
                } finally {
                  setBusy(false)
                }
              }}
            >
              <ul class="flex flex-col gap-2" aria-label="Providers">
                <For each={PROVIDERS}>
                  {(entry) => (
                    <li
                      class={[
                        'flex min-w-0 flex-col gap-0.5 rounded-md border px-3 py-2',
                        entry.provider ? '' : 'opacity-60',
                      ].join(' ')}
                    >
                      <span class="text-sm font-medium">{entry.name}</span>
                      <span class="text-xs text-muted-foreground">{entry.detail}</span>
                    </li>
                  )}
                </For>
              </ul>
              <FormField label="Name in Adea">
                <Input name="label" required maxlength={80} placeholder="Grok Bot" autofocus />
              </FormField>
              <div class="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={close}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busy()}>
                  <Show when={busy()}>
                    <Spinner size="inline" label={false} />
                  </Show>
                  Connect Grok Bot
                </Button>
              </div>
            </form>
          </Match>
          <Match when={step().kind === 'setup' && step()} keyed>
            {(current) => {
              const connected = (current as Extract<Step, { kind: 'setup' }>).connected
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
                      const link = await props.service.saveWebhook(connected.agent.id, {
                        url,
                        key,
                      })
                      setStep({ kind: 'checking', agentId: connected.agent.id, link })
                      watch(connected.agent.id)
                    } catch {
                      setError('Check the webhook URL (https) and key, then try again.')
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
                      instruction: answer the message in the body, then reply through Adea.
                    </li>
                    <li>Paste the routine's webhook URL and key below.</li>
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
                    The key stays in this computer's keychain. Messages pass through Adea's server
                    to reach you and are not stored there.
                  </p>
                  <div class="flex justify-end gap-2">
                    <Button type="button" variant="ghost" onClick={close}>
                      Finish later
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
          <Match when={step().kind === 'checking' && step()} keyed>
            {(current) => {
              const checking = current as Extract<Step, { kind: 'checking' }>
              return (
                <div class="flex flex-col gap-4">
                  <Show
                    when={checking.link.state === 'ready'}
                    fallback={
                      <p class="flex items-center gap-2 text-sm" role="status">
                        <Spinner size="inline" label={false} />
                        Waiting for the Bot to answer a check. If Grok asks to approve the reply
                        tool, approve it.
                      </p>
                    }
                  >
                    <p class="text-sm" role="status">
                      Connected. The Bot answered through Adea.
                    </p>
                  </Show>
                  <div class="flex justify-end gap-2">
                    <Show when={checking.link.state === 'pending'}>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() =>
                          void props.service
                            .ping(checking.agentId)
                            .then(() => watch(checking.agentId))
                            .catch(() => setError('The check could not be sent. Try again.'))
                        }
                      >
                        Check again
                      </Button>
                    </Show>
                    <Button
                      type="button"
                      onClick={() => {
                        const agentId = checking.agentId
                        close()
                        props.onOpenChat(agentId)
                      }}
                    >
                      Open chat
                    </Button>
                  </div>
                </div>
              )
            }}
          </Match>
        </Switch>
        <Show when={error()}>
          {(message) => (
            <Alert variant="destructive">
              <AlertDescription>{message()}</AlertDescription>
            </Alert>
          )}
        </Show>
      </div>
    </ModalDialog>
  )
}
