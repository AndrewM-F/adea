import type { ApiExternalAgentLink, MessagingConnectionsService } from '@adea-ai/api-client'
import type { AgentSummary, ProjectSummary } from '@adea-ai/types'
import { Bot, Link2, MessageCircle, Pencil, Plus, Upload } from '@lucide/solid'
import {
  createMemo,
  createSignal,
  For,
  lazy,
  Loading,
  onCleanup,
  Show,
  untrack,
  type Accessor,
} from 'solid-js'

import { AgentMessagingConnections } from './agent-messaging-connections'
import { AgentMemorySection, type AgentMemoryService } from './agent-memory-section'
import { agentAvatarSrc, setAgentAvatar, uploadedAgentAvatar } from './agent-avatars'
import { AgentStatusBadge } from './agent-status'
import { agentProfileActionNotice } from './agent-profile-notice'
import {
  agentProfileOptions,
  chosenAgentProfileOption,
  OCTY_PROFILE_OPTION,
  selectedAgentProfileOption,
  type AgentProfileOption,
} from './agent-profile-options'
import { agentProfileIds, agentProfileLabel, agentProfileStateNotice } from './agent-profile-state'
import type { ExternalAgentService } from './external-agent-connect'
import { EXTERNAL_PROVIDER_LABELS, EXTERNAL_PROVIDERS } from './external-agent-labels'
import { EXTERNAL_PROVIDER_MARKS } from './external-agent-marks'
import { keyedRows } from './keyed-rows'
import { profilePhotoFromFile } from './local-profile'
import { createClientRequestId } from './request-id'
import { WorkspaceEmpty } from './workspace-states'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Avatar, AvatarImage } from '@adea-ai/ui/components/ui/avatar'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@adea-ai/ui/components/ui/card'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Heading } from '@adea-ai/ui/components/ui/typography'

/** `requestId` stays the same across retries of one deliberate action, so a lost response cannot fork the topic. */
export type NewConversationRequest = Readonly<{ requestId: string; title: string }>

export type AgentCustomizationInput = Readonly<{
  avatarRef: string | null
  characterRef: string | null
  name: string
  profileId: string
  profileVersion: string
  roleSummary: string | null
  projectId: string | null
}>

type Props = Readonly<{
  agents: readonly AgentSummary[]
  busy: boolean
  onCreate: (
    input: Readonly<{
      name: string
      profileId: string
      profileVersion: string
      roleSummary?: string
    }>
  ) => Promise<void>
  onArchive: (agentId: string) => Promise<void>
  onMessage: (agentId: string) => Promise<void>
  /** Start a distinct topic with this Agent; the server commits one conversation per call. */
  onNewConversation: (agentId: string, topic: NewConversationRequest) => Promise<void>
  onUpdate: (agent: AgentSummary, input: AgentCustomizationInput) => Promise<void>
  projects: readonly ProjectSummary[]
  /** The saved facts of an Agent that keeps memory; left out where none is kept. */
  memory?: AgentMemoryService
  /** Agents that live with a provider, linked from this machine (#387); left out elsewhere. */
  externalAgents?: ExternalAgentService
  messaging?: MessagingConnectionsService
  /** A linked agent was made or changed: the roster reads the agents again. */
  onExternalAgentsChanged?: () => void
}>

const ExternalAgentConnectDialog = lazy(() =>
  import('./external-agent-connect').then((module) => ({
    default: module.ExternalAgentConnectDialog,
  }))
)

const EXTERNAL_STATE_LABELS = {
  pending: 'Waiting for its first answer',
  ready: 'Connected',
  revoked: 'Unlinked',
} as const

function AgentAvatar(props: {
  agent: Pick<AgentSummary, 'id' | 'avatarRef' | 'isWorkspaceLead'>
  /** A picked image not saved yet; an empty string previews the default. */
  preview?: string
}) {
  const src = () => (props.preview === undefined ? agentAvatarSrc(props.agent) : props.preview)
  return (
    <Avatar size="lg" aria-hidden="true">
      <Show when={src()} keyed>
        {(image) => <AvatarImage src={image} alt="" />}
      </Show>
      <span class="flex size-full items-center justify-center bg-muted text-muted-foreground [&_svg]:size-5">
        <Bot />
      </span>
    </Avatar>
  )
}

type ExternalProvider = ApiExternalAgentLink['provider']

/**
 * The big logo a roster card leads with: the Agent's picture (Octy for the lead), else the mark of
 * the provider it lives with, else the bot glyph. A rounded tile, like the app tiles.
 */
function AgentLogo(props: { src?: string; provider?: ExternalProvider }) {
  const mark = () => (props.provider ? EXTERNAL_PROVIDER_MARKS[props.provider] : undefined)
  return (
    <Avatar aria-hidden="true" data-agent-logo="" class="size-16 shrink-0">
      <Show when={props.src} keyed>
        {(image) => <AvatarImage src={image} alt="" />}
      </Show>
      <span class="flex size-full items-center justify-center bg-muted text-foreground">
        <Show when={mark()} fallback={<Bot class="size-8 text-muted-foreground" />}>
          {(current) => (
            <svg viewBox={current().viewBox} class="size-9" fill="currentColor">
              <path d={current().d} />
            </svg>
          )}
        </Show>
      </span>
    </Avatar>
  )
}

/**
 * A provider Adea can link an agent from, with none linked yet. The card reads as switched off
 * (dashed, faded, "Not connected") so it is never mistaken for an agent, and its one live control
 * is Connect, which opens the connect sheet on that provider.
 */
function ExternalProviderCard(props: {
  provider: ExternalProvider
  name: string
  detail: string
  onConnect: (provider: ExternalProvider) => void
}) {
  const titleId = () => `external-provider-card-${props.provider}`
  return (
    <Card
      role="article"
      aria-labelledby={titleId()}
      data-connected="false"
      data-provider-card=""
      class="min-w-0"
    >
      <CardHeader>
        <div class="flex min-w-0 flex-col items-center gap-2 text-center">
          <AgentLogo provider={props.provider} />
          <CardTitle id={titleId()} role="heading" aria-level="2" class="max-w-full">
            <span class="block truncate text-muted-foreground" title={props.name}>
              {props.name}
            </span>
          </CardTitle>
          <Badge variant="outline">Not connected</Badge>
        </div>
      </CardHeader>
      <CardContent>
        <p
          class="line-clamp-3 min-h-10 text-center text-sm text-muted-foreground"
          title={props.detail}
        >
          {props.detail}
        </p>
      </CardContent>
      <CardFooter class="mt-auto min-w-0">
        <Button
          type="button"
          variant="outline"
          class="min-w-0 flex-1"
          aria-label={`Connect ${props.name}`}
          onClick={() => props.onConnect(props.provider)}
        >
          <Link2 aria-hidden="true" />
          <span class="truncate">Connect</span>
        </Button>
      </CardFooter>
    </Card>
  )
}

/** The short profile problem a card shows; the full remediation is its tooltip. */
function profileProblem(profile: AgentSummary['profile']): string {
  return profile.state === 'unavailable'
    ? 'Profile check unavailable.'
    : `Profile version is ${profile.state}.`
}

function AgentRosterCard(props: {
  agent: Accessor<AgentSummary>
  projectById: Accessor<ReadonlyMap<string, ProjectSummary>>
  onMessage: (agent: AgentSummary) => void
  onNewConversation: (agent: AgentSummary, topic: NewConversationRequest) => Promise<void>
  onCustomize: (agent: AgentSummary) => void
}) {
  const agent = () => props.agent()
  const [naming, setNaming] = createSignal(false)
  const [starting, setStarting] = createSignal(false)
  const [startError, setStartError] = createSignal<string | null>(null)
  let pendingRequestId: string | undefined
  const role = () => agent().roleSummary ?? 'No role summary yet.'
  const project = () =>
    agent().projectId
      ? (props.projectById().get(agent().projectId!)?.name ?? 'Unavailable Project')
      : agent().isWorkspaceLead === true
        ? 'All projects'
        : 'Unassigned'
  const profile = () => agentProfileLabel(agent().profile)
  return (
    <Card role="article" aria-labelledby={`agent-card-${agent().id}`} class="min-w-0">
      <CardHeader>
        <div class="flex min-w-0 flex-col items-center gap-2 text-center">
          <AgentLogo src={agentAvatarSrc(agent())} provider={agent().external?.provider} />
          <CardTitle
            id={`agent-card-${agent().id}`}
            role="heading"
            aria-level="2"
            class="max-w-full"
          >
            <span class="block truncate" title={agent().name}>
              {agent().name}
            </span>
          </CardTitle>
          <span class="flex min-w-0 flex-wrap items-center justify-center gap-2">
            <Show when={agent().isWorkspaceLead === true}>
              <Badge variant="subtle" title="Workspace lead">
                Lead
              </Badge>
            </Show>
            <AgentStatusBadge agent={agent()} short />
          </span>
        </div>
      </CardHeader>
      <CardContent>
        <div class="flex min-w-0 flex-col gap-3">
          <p class="line-clamp-2 min-h-10 text-center text-sm" title={role()}>
            {role()}
          </p>
          <dl class="mx-auto flex min-w-0 max-w-full flex-col gap-1 text-xs">
            <div class="flex min-w-0 gap-3">
              <dt class="min-w-14 shrink-0 text-muted-foreground">Project</dt>
              <dd class="min-w-0 truncate" title={project()}>
                {project()}
              </dd>
            </div>
            <Show
              when={agent().external}
              fallback={
                <div class="flex min-w-0 gap-3">
                  <dt class="min-w-14 shrink-0 text-muted-foreground">Profile</dt>
                  <dd
                    class="min-w-0 truncate"
                    title={`${profile()} (${agentProfileIds(agent().profile)})`}
                  >
                    {profile()}
                  </dd>
                </div>
              }
            >
              {(external) => (
                <>
                  <div class="flex min-w-0 gap-3">
                    <dt class="min-w-14 shrink-0 text-muted-foreground">Lives in</dt>
                    <dd class="min-w-0 truncate">
                      {EXTERNAL_PROVIDER_LABELS[external().provider]}
                    </dd>
                  </div>
                  <div class="flex min-w-0 gap-3">
                    <dt class="min-w-14 shrink-0 text-muted-foreground">Link</dt>
                    <dd class="min-w-0 truncate">{EXTERNAL_STATE_LABELS[external().state]}</dd>
                  </div>
                  <Show when={external().sharedContext}>
                    <dd class="text-muted-foreground">Shares one memory across chats</dd>
                  </Show>
                </>
              )}
            </Show>
          </dl>
          <Show when={!agent().external && agent().profile.state !== 'available'}>
            <StatusChip
              tone="warning"
              label={profileProblem(agent().profile)}
              title={agentProfileStateNotice(agent().profile)}
            />
          </Show>
        </div>
      </CardContent>
      <CardFooter class="mt-auto min-w-0">
        <Show
          when={naming()}
          fallback={
            <div class="flex min-w-0 flex-1 items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                class="min-w-0 flex-1 basis-0"
                onClick={() => props.onMessage(agent())}
              >
                <MessageCircle aria-hidden="true" />
                <span class="truncate">Open chat</span>
              </Button>
              <ActionButton
                type="button"
                variant="outline"
                size="icon-md"
                aria-label={`New conversation with ${agent().name}`}
                tooltip="New conversation"
                onClick={() => setNaming(true)}
              >
                <Plus aria-hidden="true" />
              </ActionButton>
              <ActionButton
                type="button"
                variant="outline"
                size="icon-md"
                aria-label={`Customize ${agent().name}`}
                tooltip="Customize"
                onClick={() => props.onCustomize(agent())}
              >
                <Pencil aria-hidden="true" />
              </ActionButton>
            </div>
          }
        >
          <form
            class="flex min-w-0 flex-1 flex-col gap-2"
            onSubmit={async (event) => {
              event.preventDefault()
              const title = String(new FormData(event.currentTarget).get('topic') ?? '').trim()
              if (!title || starting()) return
              setStarting(true)
              setStartError(null)
              try {
                pendingRequestId ??= createClientRequestId()
                await props.onNewConversation(agent(), { requestId: pendingRequestId, title })
                pendingRequestId = undefined
                setNaming(false)
              } catch {
                setStartError('The conversation could not be started. Try again.')
              } finally {
                setStarting(false)
              }
            }}
          >
            <Input
              id={`new-topic-${agent().id}`}
              name="topic"
              maxlength={120}
              required
              autofocus
              aria-label={`Topic for ${agent().name}`}
              placeholder={`Topic for ${agent().name}`}
            />
            <Show when={startError()}>
              {(message) => (
                <p role="alert" class="text-xs text-destructive">
                  {message()}
                </p>
              )}
            </Show>
            <div class="flex min-w-0 flex-1 items-center gap-1.5">
              <Button type="submit" class="min-w-0 flex-1 basis-0" disabled={starting()}>
                <Show when={starting()}>
                  <Spinner size="inline" label={false} />
                </Show>
                Start
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={starting()}
                onClick={() => {
                  setNaming(false)
                  setStartError(null)
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        </Show>
      </CardFooter>
    </Card>
  )
}

export function AgentRoster(props: Props) {
  const [creating, setCreating] = createSignal(false)
  const [connecting, setConnecting] = createSignal(false)
  const [connectProvider, setConnectProvider] = createSignal<ExternalProvider | undefined>()
  const [messagingOpen, setMessagingOpen] = createSignal(false)
  // Keep the opening revision through refetches; a concurrent edit must conflict.
  const [editingAgent, setEditingAgent] = createSignal<AgentSummary | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const projectById = createMemo(
    () => new Map(props.projects.map((project) => [project.id, project]))
  )
  // Keyed by agent id: an agents refetch updates cards in place instead of
  // remounting the grid on every new object identity.
  // ADEA's own agents always come first; agents that live with a provider follow them.
  const orderedAgents = createMemo(() => [
    ...props.agents.filter((agent) => !agent.external),
    ...props.agents.filter((agent) => agent.external),
  ])
  // Every provider that can be linked from this machine and has no live link yet gets its own
  // switched-off card after the agents, so the connections Adea supports are in plain sight.
  const unconnectedProviders = createMemo(() => {
    if (!props.externalAgents) return []
    const linked = new Set(
      props.agents.flatMap((agent) =>
        agent.external && agent.external.state !== 'revoked' ? [agent.external.provider] : []
      )
    )
    return EXTERNAL_PROVIDERS.flatMap((entry) =>
      entry.provider && !linked.has(entry.provider)
        ? [{ provider: entry.provider, name: entry.name, detail: entry.detail }]
        : []
    )
  })
  const openConnect = (provider?: ExternalProvider) => {
    setConnectProvider(provider)
    setConnecting(true)
  }
  const agentRows = keyedRows(
    () => orderedAgents(),
    (agent) => agent.id,
    (previous, next) => previous.updatedAt === next.updatedAt
  )
  const renderAgent = (agent: Accessor<AgentSummary>) => (
    <AgentRosterCard
      agent={agent}
      projectById={projectById}
      onMessage={(current) => void props.onMessage(current.id)}
      onNewConversation={(current, topic) => props.onNewConversation(current.id, topic)}
      onCustomize={(current) => {
        setError(null)
        setEditingAgent(current)
      }}
    />
  )
  return (
    <section class="conventional-directory" aria-labelledby="agent-roster-title">
      <header class="conventional-surface-header conventional-surface-header--center">
        <Heading as="h1" size="title" id="agent-roster-title">
          Agents
        </Heading>
        <Button
          type="button"
          onClick={() => {
            setError(null)
            setCreating(true)
          }}
        >
          <Plus aria-hidden="true" />
          New Agent
        </Button>
        <Show when={props.externalAgents}>
          <Button type="button" variant="outline" onClick={() => openConnect()}>
            <Link2 aria-hidden="true" />
            Connect agent
          </Button>
        </Show>
        <Show when={props.messaging && props.agents.some((agent) => !agent.external)}>
          <Button type="button" variant="outline" onClick={() => setMessagingOpen(true)}>
            Messaging connections
          </Button>
        </Show>
      </header>
      <Show when={messagingOpen() && props.messaging}>
        {(service) => (
          <AgentMessagingConnections
            agents={props.agents.filter((agent) => !agent.external)}
            service={service()}
            onClose={() => setMessagingOpen(false)}
          />
        )}
      </Show>
      <Show when={connecting() ? props.externalAgents : undefined}>
        {(service) => (
          <Loading fallback={null}>
            <ExternalAgentConnectDialog
              open
              service={service()}
              initialProvider={connectProvider()}
              onClose={() => {
                setConnecting(false)
                props.onExternalAgentsChanged?.()
              }}
              onConnected={() => props.onExternalAgentsChanged?.()}
              onOpenChat={(agentId) => void props.onMessage(agentId)}
            />
          </Loading>
        )}
      </Show>
      <AgentCreateDialog
        open={creating()}
        busy={props.busy}
        error={error()}
        profiles={agentProfileOptions()}
        onCancel={() => setCreating(false)}
        onSubmit={async (input) => {
          setError(null)
          try {
            await props.onCreate(input)
            setCreating(false)
          } catch (cause) {
            setError(agentProfileActionNotice(cause))
          }
        }}
      />
      <Show when={editingAgent()} keyed>
        {(agent) => (
          <AgentCustomizationForm
            agent={agent}
            busy={props.busy}
            error={error()}
            profiles={agentProfileOptions(agent.profile)}
            onArchive={async (target) => {
              setError(null)
              try {
                await props.onArchive(target.id)
                setEditingAgent(null)
              } catch {
                setError('Agent could not be archived. Resolve linked constraints and retry.')
              }
            }}
            onCancel={() => setEditingAgent(null)}
            onSubmit={async (target, input) => {
              setError(null)
              try {
                await props.onUpdate(target, input)
                setEditingAgent(null)
              } catch (cause) {
                setError(agentProfileActionNotice(cause))
              }
            }}
            projects={props.projects}
            memory={props.memory}
          />
        )}
      </Show>
      <div class="conventional-agent-grid">
        <For each={agentRows()}>{(entry) => renderAgent(entry.item)}</For>
        <For each={unconnectedProviders()}>
          {(entry) => (
            <ExternalProviderCard
              provider={entry.provider}
              name={entry.name}
              detail={entry.detail}
              onConnect={openConnect}
            />
          )}
        </For>
      </div>
      <Show when={!props.agents.length}>
        <WorkspaceEmpty
          title="No Agents yet"
          detail="Create an agent, then start a conversation with it."
        />
      </Show>
    </section>
  )
}

function AgentCustomizationForm(props: {
  agent: AgentSummary
  busy: boolean
  error: string | null
  profiles: readonly AgentProfileOption[]
  onArchive: (agent: AgentSummary) => Promise<void>
  onCancel: () => void
  onSubmit: (agent: AgentSummary, input: AgentCustomizationInput) => Promise<void>
  projects: readonly ProjectSummary[]
  memory?: AgentMemoryService
  readImage?: (file: Blob) => Promise<string>
}) {
  // The chosen Project lives in a signal so a refreshed project list, which rebuilds
  // the native options, keeps the user's choice instead of resetting the select.
  const [projectId, setProjectId] = createSignal(untrack(() => props.agent.projectId ?? ''))
  // The picked image is kept on this device when the form is saved; `null` leaves it as it is.
  const [image, setImage] = createSignal<string | null>(null)
  const [imageFailed, setImageFailed] = createSignal(false)
  const [fileInput, setFileInput] = createSignal<HTMLInputElement>()
  let imageRequest = 0
  onCleanup(() => imageRequest++)
  const uploaded = () => image() ?? uploadedAgentAvatar(props.agent.id)
  const chooseImage = async (file: File | undefined) => {
    if (!file) return
    const request = ++imageRequest
    setImageFailed(false)
    try {
      const next = await (props.readImage ?? profilePhotoFromFile)(file)
      if (request === imageRequest) setImage(next)
    } catch {
      if (request === imageRequest) setImageFailed(true)
    }
  }
  return (
    <ModalDialog
      open
      onClose={() => props.onCancel()}
      title={`Customize ${props.agent.name}`}
      class="max-w-xl"
    >
      <form
        class="conventional-agent-customization flex min-w-0 flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          const chosen = chosenAgentProfileOption(props.profiles, form.get('profile'))
          // A choice the catalog no longer offers is never swapped for another profile: the
          // select says so and nothing is saved until a current profile is chosen.
          if (!chosen) return
          // Keeping the built-in profile keeps the Agent's own pin, whatever version it names.
          const keep =
            chosen.value === selectedAgentProfileOption(props.profiles, props.agent.profile).value
          const picked = image()
          if (picked !== null) setAgentAvatar(props.agent.id, picked)
          void props.onSubmit(props.agent, {
            avatarRef: props.agent.avatarRef ?? null,
            characterRef: String(form.get('characterRef') ?? '').trim() || null,
            name: String(form.get('name') ?? ''),
            profileId: keep ? props.agent.profile.id : chosen.profileId,
            profileVersion: keep ? props.agent.profile.version : chosen.profileVersion,
            roleSummary: String(form.get('roleSummary') ?? '').trim() || null,
            projectId: String(form.get('projectId') ?? '').trim() || null,
          })
        }}
      >
        <div class="flex flex-wrap items-center gap-3" data-slot="agent-image-setting">
          <AgentAvatar
            agent={props.agent}
            preview={
              image() === null
                ? undefined
                : image() || agentAvatarSrc({ ...props.agent, id: '' }) || ''
            }
          />
          <Input
            ref={setFileInput}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            // `w-px` beats the Input's own `w-full`. Without it this absolutely positioned picker
            // spans the dialog and overflows its scrollport, so a focus scroll shifts the form.
            class="sr-only w-px"
            tabindex={-1}
            aria-label="Agent image file"
            onChange={(event) => {
              const input = event.currentTarget
              void chooseImage(input.files?.[0]).finally(() => (input.value = ''))
            }}
          />
          <Button type="button" variant="outline" onClick={() => fileInput()?.click()}>
            <Upload aria-hidden="true" />
            {uploaded() ? 'Change image' : 'Upload image'}
          </Button>
          <Show when={uploaded()}>
            <Button type="button" variant="ghost" onClick={() => setImage('')}>
              Remove
            </Button>
          </Show>
          <Show when={imageFailed()}>
            <span role="alert" class="text-xs text-destructive">
              Couldn’t use that image
            </span>
          </Show>
          <span class="ml-auto">
            <AgentStatusBadge agent={props.agent} />
          </span>
        </div>
        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <FormField label="Name">
            <Input name="name" required maxlength={120} value={props.agent.name} />
          </FormField>
          <FormField label="Project">
            <NativeSelect
              class="w-full"
              name="projectId"
              value={projectId()}
              onChange={(event) => setProjectId(event.currentTarget.value)}
              options={[
                { value: '', label: 'Unassigned' },
                ...props.projects.map((project) => ({
                  value: project.id,
                  label: project.name,
                })),
              ]}
            />
          </FormField>
          <FormField class="col-span-full" label="Role or persona">
            <Textarea
              name="roleSummary"
              rows={3}
              maxlength={500}
              value={props.agent.roleSummary ?? ''}
            />
          </FormField>
          <FormField label="Character reference">
            <Input
              name="characterRef"
              maxlength={500}
              value={props.agent.characterRef ?? ''}
              placeholder="Optional"
            />
          </FormField>
          <AgentProfileSelect
            options={props.profiles}
            selected={selectedAgentProfileOption(props.profiles, props.agent.profile)}
          />
        </div>
        <Show when={props.agent.keepsMemory && props.memory}>
          {(memory) => <AgentMemorySection agent={props.agent} service={memory()} />}
        </Show>
        <Show when={props.error}>
          {(error) => (
            <Alert variant="destructive">
              <AlertDescription>{error()}</AlertDescription>
            </Alert>
          )}
        </Show>
        <div class="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={props.busy}>
            <Show when={props.busy}>
              <Spinner size="inline" label={false} />
            </Show>
            Save changes
          </Button>
          <AlertDialog>
            <AlertDialogTrigger as={Button} type="button" variant="outline" disabled={props.busy}>
              Archive Agent
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{`Archive ${props.agent.name}`}</AlertDialogTitle>
                <AlertDialogDescription>
                  Archive this Agent? Durable conversations and history remain linked to its stable
                  identity.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel as={Button} type="button" variant="outline">
                  Cancel
                </AlertDialogCancel>
                <AlertDialogAction
                  as={Button}
                  type="button"
                  variant="destructive"
                  disabled={props.busy}
                  onClick={() => void props.onArchive(props.agent)}
                >
                  Confirm archive
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </form>
    </ModalDialog>
  )
}

function AgentCreateDialog(props: {
  open: boolean
  busy: boolean
  error: string | null
  profiles: readonly AgentProfileOption[]
  onCancel: () => void
  onSubmit: Props['onCreate']
}) {
  const formId = 'agent-create-form'
  return (
    <ModalDialog
      open={props.open}
      onClose={() => props.onCancel()}
      title="New agent"
      class="max-w-md"
      footer={
        <>
          <Button type="button" variant="ghost" onClick={() => props.onCancel()}>
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={props.busy}>
            <Show when={props.busy}>
              <Spinner size="inline" label={false} />
            </Show>
            Create agent
          </Button>
        </>
      }
      size="fit"
    >
      <form
        id={formId}
        class="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          const chosen = chosenAgentProfileOption(props.profiles, form.get('profile'))
          // A profile that disappeared after it was chosen blocks the create; see the select.
          if (!chosen) return
          void props.onSubmit({
            name: String(form.get('name') ?? ''),
            profileId: chosen.profileId,
            profileVersion: chosen.profileVersion,
            roleSummary: String(form.get('roleSummary') ?? ''),
          })
        }}
      >
        <FormField label="Name">
          <Input name="name" required maxlength={120} autofocus />
        </FormField>
        <FormField label="Role">
          <Textarea
            name="roleSummary"
            rows={2}
            maxlength={500}
            placeholder="What does this agent do?"
          />
        </FormField>
        <AgentProfileSelect options={props.profiles} selected={OCTY_PROFILE_OPTION} />
        <Show when={props.error}>
          {(error) => (
            <Alert variant="destructive">
              <AlertDescription>{error()}</AlertDescription>
            </Alert>
          )}
        </Show>
      </form>
    </ModalDialog>
  )
}

/** The Agent's profile, picked by name from Octy and the workspace's approved profiles. */
function AgentProfileSelect(props: {
  options: readonly AgentProfileOption[]
  selected: AgentProfileOption
}) {
  // Seeded once: a refreshed catalog must not undo the person's pick.
  const [selected, setSelected] = createSignal<AgentProfileOption>(untrack(() => props.selected))
  // The catalog can drop or supersede the chosen version after it was picked.
  const missing = () => !props.options.some((option) => option.value === selected().value)
  return (
    <FormField label="Profile">
      <Input type="hidden" name="profile" value={selected().value} />
      <Select<AgentProfileOption>
        options={[...props.options]}
        value={props.options.find((option) => option.value === selected().value) ?? selected()}
        onChange={(option) => option && setSelected(option)}
        optionValue="value"
        optionTextValue="label"
        itemComponent={(item) => (
          <SelectItem item={item.item}>
            <span class="flex min-w-0 items-baseline gap-2">
              <span class="truncate">{item.item.rawValue.label}</span>
              <span class="shrink-0 text-xs text-muted-foreground">
                {item.item.rawValue.detail}
              </span>
            </span>
          </SelectItem>
        )}
      >
        <SelectTrigger
          class="w-full"
          aria-label="Profile"
          aria-invalid={missing() ? 'true' : undefined}
        >
          <SelectValue>
            {(state) => {
              const option = () => state.selectedOption() as AgentProfileOption
              return (
                <span class="flex min-w-0 items-baseline gap-2">
                  <span class="truncate">{option().label}</span>
                  <span class="shrink-0 text-xs text-muted-foreground">{option().detail}</span>
                </span>
              )
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectContent />
      </Select>
      <Show when={missing()}>
        <p role="alert" class="text-sm text-destructive">
          {selected().label} is no longer available. Choose another profile.
        </p>
      </Show>
    </FormField>
  )
}
