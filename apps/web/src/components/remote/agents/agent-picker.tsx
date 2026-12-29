import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { useNavigate } from '@tanstack/solid-router'
import { Check, Monitor, Plus, Search, Users } from '@lucide/solid'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Avatar, AvatarFallback, AvatarImage } from '@adea-ai/ui/components/ui/avatar'
import { Button } from '@adea-ai/ui/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'
import { agentAvatarSrc, externalAgentMarkProvider } from '@adea-ai/workspace-ui/agent-avatars'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { loadRemoteAgents, type RemoteAgent } from '../../../lib/remote-chat'
import { conversationKey } from '../../../lib/remote-conversation-list'
import type { ConversationRef } from '../../../lib/remote-navigation'
import { loadRoamPlaces } from '../../../lib/remote-roam'
import { NEW_ROAM_SESSION, roamChannelId } from '../../../lib/remote-roam-conversations'
import { useRemoteShell } from '../shell/remote-shell-context'

/** What an agent's row says under its name: who it is here, or what still stops it. */
function agentDetail({ agent, workspaceName }: RemoteAgent): string {
  if (agent.external)
    return agent.external.state === 'ready'
      ? 'Connected'
      : 'Finish connecting it in ADEA on your computer'
  return [agent.isWorkspaceLead ? 'Your lead' : agent.roleSummary, workspaceName]
    .filter(Boolean)
    .join(' · ')
}

/**
 * Who to talk to: the agents of every workspace, the groups and the external agents linked there.
 * An agent opens the conversation the person already has with it, or a new one. `onPick` takes the
 * choice instead, for a page that only wants to know who.
 */
export function AgentPicker(props: {
  open: boolean
  onClose: () => void
  /** The conversation on screen, or the agent chosen so far. */
  current?: Partial<ConversationRef> & { agentId?: string }
  onPick?: (choice: RemoteAgent) => void
}) {
  // Read each time it opens: an agent added on another device is in the list.
  const [agents, { refetch }] = createAsyncResource(() => props.open, loadRemoteAgents)
  // Asked beside the agents, which do not wait for a computer to answer.
  const [roamPlaces] = createAsyncResource(() => props.open, loadRoamPlaces)
  const { conversations } = useRemoteShell()
  const navigate = useNavigate()
  const [query, setQuery] = createSignal('')
  const matches = (...words: (string | undefined)[]) => {
    const needle = query().trim().toLocaleLowerCase()
    return !needle || words.some((word) => word?.toLocaleLowerCase().includes(needle))
  }
  const found = createMemo(() =>
    (agents.latest ?? []).filter((entry) =>
      matches(entry.agent.name, entry.agent.roleSummary, entry.workspaceName)
    )
  )
  const own = () => found().filter((entry) => !entry.agent.external)
  const external = () => found().filter((entry) => entry.agent.external)
  const groups = createMemo(() =>
    props.onPick
      ? []
      : (conversations.latest ?? []).filter(
          (entry) => entry.kind === 'group' && matches(entry.title, entry.workspaceName)
        )
  )
  const places = () =>
    (roamPlaces.latest ?? []).filter((place) => matches('Pi Roam', place.name, place.workspaceName))
  const close = () => {
    setQuery('')
    props.onClose()
  }
  const isCurrent = (entry: RemoteAgent) =>
    props.current?.workspaceId === entry.workspaceId &&
    (props.onPick
      ? props.current.agentId === entry.agent.id
      : entry.channelId !== undefined && props.current.channelId === entry.channelId)

  function choose(entry: RemoteAgent) {
    close()
    if (props.onPick) return props.onPick(entry)
    if (entry.channelId)
      return void navigate({
        to: '/agents/$workspaceId/$channelId',
        params: { workspaceId: entry.workspaceId, channelId: entry.channelId },
      })
    void navigate({
      to: '/agents/new',
      search: { workspace: entry.workspaceId, agent: entry.agent.id },
    })
  }

  const agentRows = (rows: readonly RemoteAgent[]) => (
    <For each={rows}>
      {(entry) => {
        const src = () => agentAvatarSrc(entry.agent)
        const externalMark = () => externalAgentMarkProvider(src())
        return (
          <PickerRow
            media={
              <Avatar size="md">
                <Show
                  when={externalMark()}
                  fallback={
                    <>
                      <AvatarImage src={src()} alt="" />
                      <AvatarFallback name={entry.agent.name} />
                    </>
                  }
                >
                  {(provider) => (
                    <span class="flex size-full items-center justify-center bg-card text-foreground">
                      <span
                        data-external-agent-mark={provider()}
                        class="inline-block size-5 bg-current"
                      />
                    </span>
                  )}
                </Show>
              </Avatar>
            }
            title={entry.agent.name}
            detail={agentDetail(entry)}
            current={isCurrent(entry)}
            disabled={entry.agent.external?.state === 'pending'}
            onChoose={() => choose(entry)}
          />
        )
      }}
    </For>
  )

  return (
    <Sheet open={props.open} onOpenChange={(open) => !open && close()}>
      <SheetContent side="bottom">
        <SheetHeader>
          <SheetTitle>Talk to</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <div class="mx-auto flex max-h-96 w-full max-w-3xl flex-col gap-4">
            <InputGroup size="lg" class="shrink-0">
              <InputGroupAddon>
                <Search aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                aria-label="Search agents and groups"
                placeholder="Search"
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
            </InputGroup>
            <Switch>
              <Match when={agents.error && !agents.latest}>
                <div class="flex flex-col items-center gap-3 py-6">
                  <p class="text-muted-foreground text-sm">Can’t load your agents</p>
                  <Button variant="outline" size="sm" touchTarget="comfortable" onClick={refetch}>
                    Try again
                  </Button>
                </div>
              </Match>
              <Match when={!agents.latest}>
                <LoadingSkeleton label="Loading agents" count={3} />
              </Match>
              <Match when={agents.latest}>
                <Section title="Agents" shown={own().length > 0}>
                  {agentRows(own())}
                </Section>
                <Section title="Groups" shown={groups().length > 0}>
                  <For each={groups()} keyed={conversationKey}>
                    {(group) => (
                      <PickerRow
                        media={
                          <span class="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md">
                            <Users class="size-4" aria-hidden="true" />
                          </span>
                        }
                        title={group().title}
                        detail={group().workspaceName}
                        current={props.current?.channelId === group().channelId}
                        onChoose={() => {
                          const { workspaceId, channelId } = group()
                          close()
                          void navigate({
                            to: '/agents/$workspaceId/$channelId',
                            params: { workspaceId, channelId },
                          })
                        }}
                      />
                    )}
                  </For>
                </Section>
                <Section title="New Pi Roam conversation" shown={places().length > 0}>
                  <For each={places()} keyed={(place) => `${place.workspaceId}/${place.machineId}`}>
                    {(place) => (
                      <PickerRow
                        media={
                          <span class="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md">
                            <Monitor class="size-4" aria-hidden="true" />
                          </span>
                        }
                        title={`On ${place().name}`}
                        detail={place().workspaceName}
                        current={false}
                        onChoose={() => {
                          const { workspaceId, machineId } = place()
                          close()
                          void navigate({
                            to: '/agents/$workspaceId/$channelId',
                            params: {
                              workspaceId,
                              channelId: roamChannelId({ machineId, session: NEW_ROAM_SESSION }),
                            },
                          })
                        }}
                      />
                    )}
                  </For>
                </Section>
                <Section title="External" shown={external().length > 0}>
                  {agentRows(external())}
                </Section>
                <div role="status" class="empty:sr-only">
                  <Show when={found().length + groups().length + places().length === 0}>
                    <p class="text-muted-foreground py-6 text-center text-sm">
                      {query().trim() ? 'No matches' : 'No agents yet'}
                    </p>
                  </Show>
                </div>
              </Match>
            </Switch>
          </div>
        </SheetBody>
        <Show when={!props.onPick} fallback={<div class="pb-safe" />}>
          <SheetFooter>
            <div class="pb-safe mx-auto w-full max-w-3xl">
              <Button
                size="lg"
                touchTarget="comfortable"
                class="w-full"
                onClick={() => {
                  close()
                  void navigate({ to: '/agents/new' })
                }}
              >
                <Plus aria-hidden="true" />
                New conversation
              </Button>
            </div>
          </SheetFooter>
        </Show>
      </SheetContent>
    </Sheet>
  )
}

function Section(props: { title: string; shown: boolean; children: JSX.Element }) {
  const heading = createUniqueId()
  return (
    <Show when={props.shown}>
      <section class="flex flex-col gap-1">
        <h3 id={heading} class="text-muted-foreground px-2 text-xs font-semibold">
          {props.title}
        </h3>
        <ul aria-labelledby={heading} class="flex flex-col">
          {props.children}
        </ul>
      </section>
    </Show>
  )
}

function PickerRow(props: {
  media: JSX.Element
  title: string
  detail: string
  current: boolean
  disabled?: boolean
  onChoose: () => void
}) {
  return (
    <li>
      <Button
        variant={props.current ? 'subtle' : 'ghost'}
        type="button"
        disabled={props.disabled}
        aria-current={props.current ? 'true' : undefined}
        class="h-auto w-full min-w-0 justify-start"
        touchTarget="comfortable"
        onClick={() => props.onChoose()}
      >
        {props.media}
        <span class="flex min-w-0 flex-1 flex-col py-1 text-start">
          <span class="truncate text-sm font-medium">{props.title}</span>
          <span class="text-muted-foreground truncate text-xs">{props.detail}</span>
        </span>
        <Show when={props.current}>
          <Check class="text-primary size-4 shrink-0" aria-hidden="true" />
        </Show>
      </Button>
    </li>
  )
}
