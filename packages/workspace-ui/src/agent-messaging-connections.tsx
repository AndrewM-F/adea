import type {
  MessagingActivity,
  MessagingConnections,
  MessagingConnectionsService,
} from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'

const activityLabels: Record<MessagingActivity, string> = {
  waiting_for_pairing: 'Waiting for you to open the pairing link in Telegram.',
  waiting_for_reply: 'Send a private text to verify the agent can reply.',
  ready: 'Verified reply sent.',
  paused: 'Messaging paused.',
  offline: 'Waiting for the host or Telegram to reconnect.',
  expired: 'The latest message or pairing link expired.',
  policy_blocked: 'The host withheld the reply.',
  attachment_unsupported: 'Only plain text is accepted. The attachment was ignored.',
  delivery_uncertain: 'Telegram did not confirm delivery. Adea will not resend this reply.',
  token_rejected: 'Telegram rejected this bot token. Disconnect and pair again.',
  polling_conflict: 'Telegram reports a webhook or another process reading this bot.',
  rate_limited: 'Telegram asked Adea to slow down.',
  provider_refused: 'Telegram refused the last operation.',
}

function problem(cause: unknown) {
  switch (cause instanceof Error ? cause.message : '') {
    case 'token_rejected':
      return 'Telegram rejected this bot token.'
    case 'polling_conflict':
      return 'Remove the bot’s webhook or stop its other poller, then try again.'
    case 'refused':
      return 'Use a bot with group joining disabled in BotFather.'
    case 'binding_conflict':
      return 'This agent or bot is already paired, or all connection slots are in use.'
    case 'messaging_host_unsupported':
      return 'This machine’s Pi host does not support Telegram messaging.'
    default:
      return 'The messaging connection could not be updated.'
  }
}

export function AgentMessagingConnections(
  props: Readonly<{
    agents: readonly AgentSummary[]
    service: MessagingConnectionsService
    onClose: () => void
  }>
) {
  const [agentId, setAgentId] = createSignal(props.agents[0]?.id ?? '')
  const [pairingLink, setPairingLink] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [state, setState] = createSignal<MessagingConnections>()
  const [loadFailed, setLoadFailed] = createSignal(false)
  let loadRevision = 0
  async function refetch() {
    const revision = ++loadRevision
    try {
      const next = await props.service.list(agentId())
      if (revision === loadRevision) {
        setLoadFailed(false)
        if (JSON.stringify(next) !== JSON.stringify(state())) setState(next)
      }
    } catch {
      if (revision === loadRevision) setLoadFailed(true)
    }
  }
  onSettled(() => void refetch())
  const refresh = setInterval(() => {
    if (!busy()) void refetch()
  }, 3000)
  onCleanup(() => {
    ++loadRevision
    clearInterval(refresh)
  })

  async function change(work: () => Promise<unknown>) {
    if (busy()) return
    setBusy(true)
    setError(undefined)
    try {
      await work()
      await refetch()
    } catch (cause) {
      setError(problem(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      open
      onClose={props.onClose}
      title="Messaging connections"
      description="Connect an agent to a private Telegram chat."
      class="max-w-lg"
      size="fit"
    >
      <div class="flex flex-col gap-4">
        <FormField label="Agent">
          <NativeSelect
            value={agentId()}
            disabled={busy()}
            onChange={(event) => {
              setPairingLink(undefined)
              setError(undefined)
              setState(undefined)
              setAgentId(event.currentTarget.value)
              void refetch()
            }}
            options={props.agents.map((agent) => ({ value: agent.id, label: agent.name }))}
          />
        </FormField>
        <p>Slack and Discord are unavailable.</p>
        <Show when={loadFailed()}>
          <Alert variant="destructive">
            <AlertDescription>Messaging connections could not be loaded.</AlertDescription>
          </Alert>
        </Show>
        <Show when={!loadFailed() && state()} keyed>
          {(latest) => (
            <Show
              when={latest.bindings.length}
              fallback={
                <Show
                  when={latest.telegramAvailable}
                  fallback={<p>Telegram needs a compatible Pi host running on this Mac.</p>}
                >
                  <form
                    class="flex flex-col gap-3"
                    onSubmit={(event) => {
                      event.preventDefault()
                      const form = event.currentTarget
                      const token = String(new FormData(form).get('token') ?? '').trim()
                      form.reset()
                      const id = agentId()
                      if (token)
                        void change(async () =>
                          setPairingLink((await props.service.connect(id, token)).link)
                        )
                    }}
                  >
                    <p>
                      Create a bot in BotFather and disable group joining. Telegram receives your
                      private messages and the agent’s plain-text replies. This connection keeps its
                      own conversation and omits private Adea history. Keep Adea running on this Mac
                      for replies. Attachments are ignored.
                    </p>
                    <FormField label="BotFather API token">
                      <Input
                        type="password"
                        name="token"
                        autocomplete="off"
                        required
                        maxlength={100}
                      />
                    </FormField>
                    <Button type="submit" disabled={busy()}>
                      Connect Telegram
                    </Button>
                  </form>
                </Show>
              }
            >
              <For each={latest.bindings}>
                {(row) => (
                  <section class="flex flex-col gap-3">
                    <p>Telegram @{row.username}</p>
                    <p aria-live="polite">
                      {row.activity ? activityLabels[row.activity] : 'Checking the connection…'}
                    </p>
                    <Show when={!row.paired && pairingLink()}>
                      {(link) => (
                        <div class="flex flex-col gap-2">
                          <p>
                            Open the link with the Telegram account you want to authorize, then tap
                            Start. The link expires in 10 minutes.
                          </p>
                          <Button as="a" href={link()} target="_blank" rel="noopener noreferrer">
                            Pair in Telegram
                          </Button>
                        </div>
                      )}
                    </Show>
                    <div class="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy()}
                        onClick={() =>
                          void change(() =>
                            props.service.configure(agentId(), row.id, !row.read, row.post)
                          )
                        }
                      >
                        {row.read ? 'Pause reading' : 'Resume reading'}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy()}
                        onClick={() =>
                          void change(() =>
                            props.service.configure(agentId(), row.id, row.read, !row.post)
                          )
                        }
                      >
                        {row.post ? 'Pause replies' : 'Resume replies'}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy()}
                        onClick={() =>
                          void change(async () => {
                            await props.service.revoke(agentId(), row.id)
                            setPairingLink(undefined)
                          })
                        }
                      >
                        Disconnect Telegram
                      </Button>
                    </div>
                  </section>
                )}
              </For>
            </Show>
          )}
        </Show>
        <Show when={error()}>
          <Alert variant="destructive">
            <AlertDescription>{error()}</AlertDescription>
          </Alert>
        </Show>
      </div>
    </ModalDialog>
  )
}
