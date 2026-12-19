import type {
  MessagingActivity,
  MessagingConnections,
  MessagingConnectionsService,
} from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { createSignal, For, onCleanup, onSettled, Show, untrack } from 'solid-js'

import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'

import { ServiceMark } from './service-mark'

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
      return 'Octy’s Pi host on this computer does not support Telegram yet.'
    default:
      return 'The messaging connection could not be updated.'
  }
}

/**
 * Settings › Connections › Messaging › Telegram: links one of the workspace's own Agents to a
 * Telegram bot the person makes in BotFather, so they can message that Agent from a private chat.
 * The Agent choice shows only when there is more than one; the lead comes first and is the default.
 */
export function TelegramConnectDialog(
  props: Readonly<{
    agents: readonly AgentSummary[]
    service: MessagingConnectionsService
    onClose: () => void
  }>
) {
  const name = () => MESSAGING_PROVIDER_NAMES[props.provider]
  // The first Agent (the lead) is only the starting choice; the picker owns it after that.
  const [agentId, setAgentId] = createSignal(untrack(() => props.agents[0]?.id ?? ''))
  const [pairing, setPairing] = createSignal<MessagingPairing>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [state, setState] = createSignal<MessagingConnections>()
  const [loadFailed, setLoadFailed] = createSignal(false)
  createNoticeToast(() => loadFailed() && `${name()} connections could not be loaded.`, {
    key: 'messaging-connections-load',
  })
  createNoticeToast(error, { key: 'messaging-connections-error' })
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
      setError(problem(props.provider, cause))
    } finally {
      setBusy(false)
    }
  }

  const available = (latest: MessagingConnections) =>
    props.provider === 'telegram'
      ? latest.telegramAvailable
      : latest.available?.[props.provider] === true && props.service.pair !== undefined

  async function pair(id: string, form: FormData) {
    const token = String(form.get('token') ?? '').trim()
    const appToken = String(form.get('appToken') ?? '').trim()
    if (!token || (props.provider === 'slack' && !appToken)) return
    if (props.provider === 'telegram') {
      setPairing(await props.service.connect(id, token))
      return
    }
    const pairWith = props.service.pair
    if (!pairWith) return
    setPairing(
      await pairWith(
        id,
        props.provider === 'slack'
          ? { provider: 'slack', token, appToken }
          : { provider: 'discord', token }
      )
    )
  }

  const agentName = () => props.agents.find((agent) => agent.id === agentId())?.name ?? 'your Agent'
  const rows = (latest: MessagingConnections) =>
    latest.bindings.filter((row) => row.provider === props.provider)

  return (
    <ModalDialog
      open
      onClose={props.onClose}
      title={`Connect ${name()}`}
      description={
        props.provider === 'telegram'
          ? `Message ${agentName()} from a private Telegram chat.`
          : `Message ${agentName()} from a direct message on ${name()}.`
      }
      class="max-w-lg"
      size="fit"
    >
      <div class="flex flex-col gap-4">
        <Show when={props.agents.length > 1}>
          <FormField label="Agent">
            <NativeSelect
              value={agentId()}
              disabled={busy()}
              onChange={(event) => {
                setPairing(undefined)
                setError(undefined)
                setState(undefined)
                setAgentId(event.currentTarget.value)
                void refetch()
              }}
              options={props.agents.map((agent) => ({ value: agent.id, label: agent.name }))}
            />
          </FormField>
        </Show>
        <Show when={!loadFailed() && state()} keyed>
          {(latest) => (
            <Show
              when={rows(latest).length}
              fallback={
                <Show
                  when={available(latest)}
                  fallback={
                    <p role="status" class="text-sm text-muted-foreground">
                      {name()} needs Octy’s Pi host running on this computer. Turn it on in Machines
                      › Octy, then come back here.
                    </p>
                  }
                >
                  <form
                    class="flex flex-col gap-4"
                    onSubmit={(event) => {
                      event.preventDefault()
                      const form = event.currentTarget
                      const data = new FormData(form)
                      form.reset()
                      const id = agentId()
                      void change(() => pair(id, data))
                    }}
                  >
                    <Steps provider={props.provider} />
                    <FormField
                      label={props.provider === 'telegram' ? 'BotFather API token' : 'Bot token'}
                    >
                      <Input
                        type="password"
                        name="token"
                        autocomplete="off"
                        placeholder={
                          props.provider === 'telegram'
                            ? '123456789:AA…'
                            : props.provider === 'slack'
                              ? 'xoxb-…'
                              : 'Bot token'
                        }
                        required
                        maxlength={300}
                      />
                    </FormField>
                    <Show when={props.provider === 'slack'}>
                      <FormField label="App-level token">
                        <Input
                          type="password"
                          name="appToken"
                          autocomplete="off"
                          placeholder="xapp-…"
                          required
                          maxlength={300}
                        />
                      </FormField>
                    </Show>
                    <p class="text-sm text-muted-foreground">
                      {props.provider === 'telegram'
                        ? 'Telegram sees your messages and the Agent’s plain-text replies, nothing else from ADEA.'
                        : `Only your direct messages with the bot are read, and replies stay there. ${name()} sees nothing else from ADEA.`}{' '}
                      Keep ADEA running on this computer for replies.
                    </p>
                    <div class="flex justify-end">
                      <Button type="submit" disabled={busy()}>
                        {`Connect ${name()}`}
                      </Button>
                    </div>
                  </form>
                </Show>
              }
            >
              <For each={rows(latest)}>
                {(row) => (
                  <section class="flex flex-col gap-3">
                    <div class="flex min-w-0 items-center gap-3">
                      <ServiceMark serviceId={props.provider} name={name()} />
                      <span class="truncate text-sm font-medium">
                        {row.team ? `@${row.username} in ${row.team}` : `@${row.username}`}
                      </span>
                    </div>
                    <p aria-live="polite" class="text-sm text-muted-foreground">
                      {row.activity
                        ? messagingActivityLabel(props.provider, row.activity)
                        : 'Checking the connection…'}
                    </p>
                    <Show when={!row.paired ? pairing() : undefined}>
                      {(current) => (
                        <Show
                          when={current().code}
                          fallback={
                            <Show when={current().link}>
                              {(link) => (
                                <div class="flex flex-col gap-2">
                                  <p class="text-sm">
                                    Open the link with the Telegram account you want to use, then
                                    tap Start. The link expires in 10 minutes.
                                  </p>
                                  <Button
                                    as="a"
                                    href={link()}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                  >
                                    Pair in Telegram
                                  </Button>
                                </div>
                              )}
                            </Show>
                          }
                        >
                          {(code) => (
                            <div class="flex flex-col gap-2" data-pairing-code>
                              <p class="text-sm">
                                {`Send this code to @${row.username} in a direct message from your own account. It expires in 10 minutes.`}
                              </p>
                              <code class="truncate rounded-md border border-border bg-muted px-3 py-2 text-sm">
                                {code()}
                              </code>
                              <div class="flex flex-wrap justify-end gap-2">
                                <Button
                                  type="button"
                                  variant="outline"
                                  onClick={() => void navigator.clipboard?.writeText(code())}
                                >
                                  Copy code
                                </Button>
                                <Show when={current().link}>
                                  {(link) => (
                                    <Button
                                      as="a"
                                      href={link()}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                    >
                                      {`Open ${name()}`}
                                    </Button>
                                  )}
                                </Show>
                              </div>
                            </div>
                          )}
                        </Show>
                      )}
                    </Show>
                    <div class="flex flex-wrap justify-end gap-2">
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
                            setPairing(undefined)
                          })
                        }
                      >
                        {`Disconnect ${name()}`}
                      </Button>
                    </div>
                  </section>
                )}
              </For>
            </Show>
          )}
        </Show>
      </div>
    </ModalDialog>
  )
}

/**
 * Settings › Connections › Messaging › Telegram: the shared dialog for Telegram, kept under its
 * original name for existing callers.
 */
export function TelegramConnectDialog(
  props: Readonly<{
    agents: readonly AgentSummary[]
    service: MessagingConnectionsService
    onClose: () => void
  }>
) {
  return <MessagingConnectDialog provider="telegram" {...props} />
}
