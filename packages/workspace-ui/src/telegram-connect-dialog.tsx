import type {
  MessagingActivity,
  MessagingConnection,
  MessagingConnections,
  MessagingConnectionsService,
  MessagingPairing,
  MessagingProvider,
} from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from 'solid-js'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import type { JSX } from '@solidjs/web'

import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'

import { KEYRING_REFUSED } from './keyring-refused'
import { ServiceMark } from './service-mark'
import {
  type AgentChoicesProjection,
  type MessagingConnectionsView,
  projectAgentChoices,
  projectMessagingConnections,
  refreshMessagingConnections,
} from './telegram-connect-model'

export const MESSAGING_PROVIDER_NAMES: Readonly<Record<MessagingProvider, string>> = {
  telegram: 'Telegram',
  slack: 'Slack',
  discord: 'Discord',
}

/** What each gateway state means, in the provider's own words. */
export function messagingActivityLabel(provider: MessagingProvider, activity: MessagingActivity) {
  const name = MESSAGING_PROVIDER_NAMES[provider]
  switch (activity) {
    case 'waiting_for_pairing':
      return provider === 'telegram'
        ? 'Waiting for you to open the pairing link in Telegram.'
        : `Waiting for the pairing code in a direct message on ${name}.`
    case 'waiting_for_reply':
      return provider === 'telegram'
        ? 'Send a private text to verify the agent can reply.'
        : 'Send a direct message to verify the agent can reply.'
    case 'ready':
      return 'Verified reply sent.'
    case 'paused':
      return 'Messaging paused.'
    case 'offline':
      return `Waiting for the host or ${name} to reconnect.`
    case 'expired':
      return 'The latest message or pairing code expired.'
    case 'policy_blocked':
      return 'The host withheld the reply.'
    case 'attachment_unsupported':
      return 'Only plain text is accepted. The attachment was ignored.'
    case 'delivery_uncertain':
      return `${name} did not confirm delivery. ADEA will not resend this reply.`
    case 'token_rejected':
      return `${name} rejected this bot token. Disconnect and pair again.`
    case 'polling_conflict':
      return 'Telegram reports a webhook or another process reading this bot.'
    case 'rate_limited':
      return `${name} asked ADEA to slow down.`
    case 'provider_refused':
      return `${name} refused the last operation.`
    case 'missing_scopes':
      return provider === 'slack'
        ? 'The Slack app needs the chat:write and im:history bot scopes.'
        : 'The Discord bot asked for intents ADEA does not use.'
    case 'public_bot':
      return 'Turn off Public Bot in the Discord Developer Portal.'
    case 'model_needed':
      return 'This agent has no model to answer with. Add a provider key, then send your message again.'
    case 'damaged':
      return 'This connection can’t be read any more. Disconnect it, then connect again.'
  }
}

/** One whose record is damaged can only be disconnected. */
const manageable = (row: MessagingConnection) => row.activity !== 'damaged'

const NO_ROWS: readonly MessagingConnection[] = []

function problem(provider: MessagingProvider, cause: unknown) {
  const name = MESSAGING_PROVIDER_NAMES[provider]
  switch (cause instanceof Error ? cause.message : '') {
    case 'token_rejected':
      return `${name} rejected this token.`
    case 'polling_conflict':
      return 'Remove the bot’s webhook or stop its other poller, then try again.'
    case 'refused':
      return provider === 'telegram'
        ? 'Use a bot with group joining disabled in BotFather.'
        : `${name} refused this bot.`
    case 'missing_scopes':
      return provider === 'slack'
        ? 'Add the chat:write and im:history bot scopes, reinstall the app, then try again.'
        : `${name} refused the bot’s settings.`
    case 'public_bot':
      return 'Turn off Public Bot for this application, then try again.'
    case 'binding_conflict':
      return 'This agent or bot is already paired, here or in another workspace on this computer, or all connection slots are in use.'
    case 'credential_store_unavailable':
      return KEYRING_REFUSED
    case 'messaging_host_unsupported':
      return `${name} needs Pi Roam running on this computer. Open Settings › Machines to see how it is doing.`
    default:
      return 'The messaging connection could not be updated.'
  }
}

/**
 * Opens Slack's own app creation with every setting filled in: Socket Mode, the two bot scopes, the
 * direct-message event and an open Messages tab. The person still reviews and creates it there.
 */
const SLACK_APP_LINK = `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(
  JSON.stringify({
    display_information: { name: 'Octy' },
    features: {
      app_home: {
        home_tab_enabled: false,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      bot_user: { display_name: 'Octy', always_online: false },
    },
    oauth_config: { scopes: { bot: ['chat:write', 'im:history'] } },
    settings: {
      event_subscriptions: { bot_events: ['message.im'] },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  })
)}`

function StepLink(props: { href: string; children: JSX.Element }): JSX.Element {
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noopener noreferrer"
      class="text-primary underline-offset-4 hover:underline"
    >
      {props.children}
    </a>
  )
}

/** How to make a bot of one's own, and which tokens to paste. */
function Steps(props: { provider: MessagingProvider }): JSX.Element {
  return (
    <Show
      when={props.provider === 'telegram'}
      fallback={
        <Show
          when={props.provider === 'slack'}
          fallback={
            <ol data-discord-steps class="flex list-decimal flex-col gap-2 ps-5 text-sm">
              <li>
                In the{' '}
                <StepLink href="https://discord.com/developers/applications">
                  Discord Developer Portal
                </StepLink>
                , create an application.
              </li>
              <li>
                On <strong>Installation</strong>, set Install Link to <strong>None</strong> and
                save.
              </li>
              <li>
                On <strong>Bot</strong>, turn off <strong>Public Bot</strong> so only you can add
                it, and save.
              </li>
              <li>Reset the token and paste it here.</li>
            </ol>
          }
        >
          <ol data-slack-steps class="flex list-decimal flex-col gap-2 ps-5 text-sm">
            <li>
              <StepLink href={SLACK_APP_LINK}>Create the Slack app</StepLink> with its settings
              filled in, then choose <strong>Install to Workspace</strong>.
            </li>
            <li>
              On <strong>OAuth &amp; Permissions</strong>, copy the bot token.
            </li>
            <li>
              On <strong>Basic Information</strong>, make an app-level token with{' '}
              <code>connections:write</code>. Paste both here.
            </li>
          </ol>
        </Show>
      }
    >
      <ol data-telegram-steps class="flex list-decimal flex-col gap-2 ps-5 text-sm">
        <li>
          In Telegram, open <strong>@BotFather</strong> and send <code>/newbot</code>. Pick a name
          and a username for the bot.
        </li>
        <li>
          Send <code>/setjoingroups</code>, choose the bot, then choose <strong>Disable</strong> so
          it stays private.
        </li>
        <li>Paste the token BotFather sent you here.</li>
      </ol>
    </Show>
  )
}

/**
 * The shared pairing dialog: links one of the workspace's own Agents to a bot the person makes
 * at Telegram, Slack or Discord, so they can message that Agent from one private conversation.
 * The Agent choice shows only when there is more than one; the lead comes first and is the
 * default. A connection reads as verified only after a reply went out and was confirmed.
 */
export function MessagingConnectDialog(
  props: Readonly<{
    provider: MessagingProvider
    agents: readonly AgentSummary[]
    /** The Agent to start on; the first one when absent. */
    agentId?: string | undefined
    service: MessagingConnectionsService
    onClose: () => void
    /** A change was made. It can land after the person closed the dialog on it. */
    onChanged?: () => void
  }>
) {
  const activityText = (activity: MessagingActivity | undefined) =>
    activity ? messagingActivityLabel(props.provider, activity) : 'Checking the connection…'
  const name = () => MESSAGING_PROVIDER_NAMES[props.provider]
  // The given or first Agent (the lead) is only the starting choice; the picker owns it after that.
  const [agentId, setAgentId] = createSignal(
    untrack(() => props.agentId ?? props.agents[0]?.id ?? '')
  )
  const [pairing, setPairing] = createSignal<MessagingPairing>()
  const [busy, setBusySignal] = createSignal(false)
  let body: HTMLDivElement | undefined
  // Connecting or disconnecting swaps the token form and the bot's row for each other: focus goes
  // to the first thing to do in what replaced the pressed button.
  const setBusy = keepFocusWhile(setBusySignal, () =>
    body?.querySelector<HTMLElement>('form input, section a, section button:not(:disabled)')
  )
  const [error, setError] = createSignal<string>()
  const [state, setState] = createSignal<MessagingConnections>()
  const [loadFailed, setLoadFailed] = createSignal(false)
  createNoticeToast(() => loadFailed() && `${name()} connections could not be loaded.`, {
    key: 'messaging-connections-load',
  })
  createNoticeToast(error, { key: 'messaging-connections-error' })
  let loadRevision = 0
  /** `id` is passed in after a pick: a signal written in this tick still reads as it was. */
  async function refetch(id = agentId()) {
    const revision = ++loadRevision
    try {
      const next = await props.service.list(id)
      if (revision === loadRevision) {
        setLoadFailed(false)
        const before = state()
        const refresh = refreshMessagingConnections(before, next, props.provider)
        // A link or code that has just run out is no longer offered.
        if (before && refresh.changed && refresh.ranOut && !refresh.wasRanOut) setPairing(undefined)
        if (refresh.changed) setState(refresh.connections)
      }
    } catch {
      if (revision === loadRevision) setLoadFailed(true)
    }
  }
  onSettled(() => {
    void refetch()
    return visibleInterval(() => {
      if (!busy()) void refetch()
    }, 3000)
  })
  onCleanup(() => {
    ++loadRevision
  })

  async function change(work: () => Promise<unknown>) {
    if (busy()) return
    setBusy(true)
    setError(undefined)
    try {
      await work()
      props.onChanged?.()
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

  // A fresh list with identical ids and names keeps the picker options and their DOM.
  let agentChoicesCache: AgentChoicesProjection | undefined
  const agentChoices = createMemo(() => {
    agentChoicesCache = projectAgentChoices(props.agents, agentChoicesCache)
    return agentChoicesCache
  })
  const agentName = () => agentChoices().names.get(agentId()) ?? 'your Agent'
  // One pass per changed snapshot; an unchanged provider slice keeps its rows array and row objects.
  let connectionsViewCache: MessagingConnectionsView | undefined
  const connectionsView = createMemo(() => {
    const latest = state()
    if (!latest) {
      connectionsViewCache = undefined
      return undefined
    }
    connectionsViewCache = projectMessagingConnections(latest, props.provider, connectionsViewCache)
    return connectionsViewCache
  })
  const rows = () => connectionsView()?.rows ?? NO_ROWS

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
      <div ref={(element) => (body = element)} class="flex flex-col gap-4">
        <Show when={props.agents.length > 1}>
          <FormField label="Agent">
            <NativeSelect
              value={agentId()}
              disabled={busy()}
              onChange={(event) => {
                setPairing(undefined)
                setError(undefined)
                setState(undefined)
                const picked = event.currentTarget.value
                setAgentId(picked)
                void refetch(picked)
              }}
              options={agentChoices().options}
            />
          </FormField>
        </Show>
        {/* Not keyed: a re-read, or one that failed, keeps the form and what is typed in it. */}
        <Show when={state()}>
          {(latest) => (
            <Show
              when={rows().length}
              fallback={
                <Show
                  when={available(latest())}
                  fallback={
                    <p role="status" class="text-sm text-muted-foreground">
                      {name()} needs Pi Roam running on this computer. Open Settings › Machines to
                      see how it is doing, then come back here.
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
              <For each={rows()} keyed={(row) => row.id}>
                {(row) => (
                  <section class="flex flex-col gap-3">
                    <div class="flex min-w-0 items-center gap-3">
                      <ServiceMark serviceId={props.provider} name={name()} />
                      <span
                        class="min-w-0 truncate text-sm font-medium"
                        title={row().username ? `@${row().username}` : undefined}
                      >
                        {!row().username
                          ? name()
                          : row().team
                            ? `@${row().username} in ${row().team}`
                            : `@${row().username}`}
                      </span>
                    </div>
                    <p aria-live="polite" class="text-sm text-muted-foreground">
                      {activityText(row().activity)}
                    </p>
                    <Show when={!row().paired ? pairing() : undefined}>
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
                                {`${
                                  current().invite
                                    ? 'Add the bot to a server you are in, then send'
                                    : 'Send'
                                } this code to @${row().username} in a direct message from your own account. It expires in 10 minutes.`}
                              </p>
                              <code class="wrap-anywhere rounded-md border border-border bg-muted px-3 py-2 text-sm">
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
                                <Show when={current().invite}>
                                  {(invite) => (
                                    <Button
                                      as="a"
                                      variant="outline"
                                      href={invite()}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                    >
                                      Add bot to a server
                                    </Button>
                                  )}
                                </Show>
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
                      <Show when={manageable(row()) && !row().paired && props.service.renew} keyed>
                        {(renew) => (
                          <Button
                            type="button"
                            variant="outline"
                            disabled={busy()}
                            onClick={() =>
                              void change(async () => {
                                setPairing(await renew(agentId(), row().id))
                              })
                            }
                          >
                            {props.provider === 'telegram' ? 'New link' : 'New code'}
                          </Button>
                        )}
                      </Show>
                      <Show when={manageable(row())}>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={busy()}
                          onClick={() =>
                            void change(() =>
                              props.service.configure(agentId(), row().id, !row().read, row().post)
                            )
                          }
                        >
                          {row().read ? 'Pause reading' : 'Resume reading'}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={busy()}
                          onClick={() =>
                            void change(() =>
                              props.service.configure(agentId(), row().id, row().read, !row().post)
                            )
                          }
                        >
                          {row().post ? 'Pause replies' : 'Resume replies'}
                        </Button>
                      </Show>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy()}
                        onClick={() =>
                          void change(async () => {
                            await props.service.revoke(agentId(), row().id)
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
