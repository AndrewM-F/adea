import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type {
  AgentHqApiClient,
  ApiAgentModelProfile,
  ApiExternalAgentLink,
  MessagingConnectionsService,
} from '@adea-ai/api-client'
import { isDeviceLeadProfilePin, type AgentSummary, type ProjectSummary } from '@adea-ai/types'
import { Bot, Download, FileUp, Link2, MessageCircle, Pencil, Plus, Upload } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Loading,
  onCleanup,
  Show,
  untrack,
  type Accessor,
  onSettled,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import { keepFocus } from './keep-focus'
import { AgentChannelsSection } from './agent-channels-section'
import { AgentMemorySection, type AgentMemoryService } from './agent-memory-section'
import {
  createAgentSetupService,
  type AgentSetupDeps,
  type AgentSetupService,
} from './agent-setup-model'
import { AgentNotificationsSection } from './agent-notifications-section'
import type { AgentModelProfilesService } from './agent-model-profile-dialog'
import { AgentProfileSection, type AgentProfileService } from './agent-profile-section'
import { AgentRulesSection } from './agent-rules-section'
import type { OctyRulesService } from './octy-rules-model'
import {
  agentAvatarSrc,
  agentOwnImage,
  externalAgentMarkProvider,
  setAgentAvatar,
  uploadedAgentAvatar,
} from './agent-avatars'
import { AgentStatusBadge } from './agent-status'
import { agentProfileActionNotice } from './agent-profile-notice'
import {
  agentProfileOptions,
  chosenAgentProfileOption,
  OCTY_PROFILE_OPTION,
  selectedAgentProfileOption,
  type AgentProfileOption,
  type ModelProfileList,
} from './agent-profile-options'
import { agentProfileStateNotice } from './agent-profile-state'
import type { ExternalAgentService } from './external-agent-connect'
import type { WorkspaceSettingsProvider } from './platform'
import { EXTERNAL_PROVIDER_LABELS, EXTERNAL_PROVIDERS } from './external-agent-labels'
import { keyedRows } from './keyed-rows'
import { type LinkableProvider, projectAgentRoster, sameAgentSummary } from './agent-roster-model'
import { profilePhotoFromFile } from './local-profile'
import { agentSetupBlocked, useModelSetup } from './model-setup'
import { createOnce } from './kept-request-keys'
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
import {
  createNoticeToast,
  dismissNotice,
  notifyError,
  notifyInfo,
  notifySuccess,
} from '@adea-ai/app-ui/lib/notify'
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
export type NewConversationRequest = Readonly<{
  requestId: string
  title: string
}>

export type AgentCustomizationInput = Readonly<{
  avatarRef: string | null
  characterRef: string | null
  name: string
  profileId: string
  profileVersion: string
  roleSummary: string | null
  projectId: string | null
  /**
   * The named model profile picked (#437), null for the workspace default; absent where the
   * workspace keeps none, which leaves the Agent's as it is.
   */
  modelProfileId?: string | null
}>

type Props = Readonly<{
  agents: readonly AgentSummary[]
  /** The first read of the Agents is still running, so an empty list says nothing yet. */
  loading?: boolean
  busy: boolean
  onCreate: (
    input: Readonly<{
      name: string
      profileId: string
      profileVersion: string
      roleSummary?: string
      /** The named model profile picked for it (#437); absent runs with the default. */
      modelProfileId?: string
      /** The same for every retry of one unchanged form, so a lost answer never makes two. */
      idempotencyKey: string
    }>
  ) => Promise<void>
  onArchive: (agentId: string) => Promise<void>
  onMessage: (agentId: string) => Promise<void>
  /** Start a distinct topic with this Agent; the server commits one conversation per call. */
  onNewConversation: (agentId: string, topic: NewConversationRequest) => Promise<void>
  /**
   * Answers the Agent's revision after the save, where it is known. A save can take several steps;
   * `onSaved` hands back the Agent after each, which stands even when a later step fails.
   */
  onUpdate: (
    agent: AgentSummary,
    input: AgentCustomizationInput,
    onSaved?: (agent: AgentSummary) => void
  ) => Promise<number | void>
  projects: readonly ProjectSummary[]
  /** Reads whether this workspace has a model to run, so no Agent reads Ready without one. */
  models?: Readonly<{ client: AgentHqApiClient; workspaceId: string }>
  /** The saved facts of an Agent that keeps memory; left out where none is kept. */
  memory?: AgentMemoryService
  /** This computer's preferences, for each agent's Notifications; left out where none is kept. */
  notifications?: WorkspaceSettingsProvider
  /** An Agent's profile settings and skills (`profileSettings`); left out where none are kept. */
  profile?: AgentProfileService
  /**
   * The signed-in workspace's named model and effort profiles (#437), listed in the Profile picker
   * with New profile and Edit; left out where the workspace keeps none.
   */
  modelProfiles?: AgentModelProfilesService
  /**
   * An Agent's standing rules (#448), kept by the Control Plane on the machine that runs it; left
   * out where the client cannot reach them, and the Customize dialog then shows no Rules.
   */
  rules?: OctyRulesService
  /** Each agent's Channels (Telegram, Slack, Discord); left out where ADEA Desktop is not here. */
  messaging?: MessagingConnectionsService
  /** Agents that live with a provider, linked from this machine (#387); left out elsewhere. */
  externalAgents?: ExternalAgentService
  /** A linked agent was made or changed: the roster reads the agents again. */
  onExternalAgentsChanged?: () => void
  /** Export setup in Customize, and Import setup where drafts are kept (#443). */
  setup?: AgentSetupDeps
  /** A draft was imported or enabled, or a model profile was deleted: the roster reads the agents again. */
  onSetupChanged?: () => void
}>

const AgentSetupExportDialog = lazy(
  () =>
    import('./agent-setup-dialogs').then((module) => ({
      default: module.AgentSetupExportDialog,
    })),
  { dismiss: (props) => props.onClose() }
)
const AgentSetupImportDialog = lazy(
  () =>
    import('./agent-setup-dialogs').then((module) => ({
      default: module.AgentSetupImportDialog,
    })),
  { dismiss: (props) => props.onClose() }
)

const ExternalAgentConnectDialog = lazy(
  () =>
    import('./external-agent-connect').then((module) => ({
      default: module.ExternalAgentConnectDialog,
    })),
  { dismiss: (props) => props.onClose() }
)

const AgentConnectionKeySection = lazy(() =>
  import('./external-agent-key').then((module) => ({
    default: module.AgentConnectionKeySection,
  }))
)

/** A linked agent's corner status: short label, tone, and the full state as its detail. */
const EXTERNAL_STATES = {
  pending: { label: 'Waiting', tone: 'warning', detail: 'Waiting for its first answer' },
  ready: { label: 'Connected', tone: 'success', detail: 'Connected' },
  revoked: { label: 'Unlinked', tone: 'neutral', detail: 'Unlinked' },
} as const

function AgentAvatar(props: {
  agent: Pick<AgentSummary, 'id' | 'avatarRef' | 'external' | 'isWorkspaceLead'>
  /** A picked image not saved yet; an empty string previews the default. */
  preview?: string
}) {
  const src = () => (props.preview === undefined ? agentAvatarSrc(props.agent) : props.preview)
  const externalMark = () => externalAgentMarkProvider(src())
  return (
    <Avatar size="lg" aria-hidden="true">
      <Show
        when={externalMark()}
        fallback={
          <>
            <Show when={src()} keyed>
              {(image) => <AvatarImage src={image} alt="" />}
            </Show>
            <span class="flex size-full items-center justify-center bg-muted text-muted-foreground [&_svg]:size-5">
              <Bot />
            </span>
          </>
        }
      >
        {(provider) => (
          <span class="flex size-full items-center justify-center bg-card text-foreground">
            <span data-external-agent-mark={provider()} class="inline-block size-6 bg-current" />
          </span>
        )}
      </Show>
    </Avatar>
  )
}

type ExternalProvider = ApiExternalAgentLink['provider']

/**
 * The big logo a roster card leads with, like the GitButler onboarding card's hero: the mark on a
 * soft glow, no tile. The Agent's picture (Octy for the lead), else the mark of the provider it
 * lives with, else the bot glyph.
 */
function AgentLogo(props: { src?: string; provider?: ExternalProvider }) {
  return (
    <span
      aria-hidden="true"
      data-agent-logo=""
      data-octy={props.src && !props.provider ? '' : undefined}
      class="relative flex size-20 shrink-0 items-center justify-center text-foreground"
    >
      <Show
        when={props.src}
        keyed
        fallback={
          <Show
            when={props.provider}
            fallback={<Bot class="relative size-12 text-muted-foreground" />}
          >
            <span data-external-agent-mark={props.provider} class="relative size-14 bg-current" />
          </Show>
        }
      >
        {(image) => <img src={image} alt="" class="relative size-20 rounded-2xl object-contain" />}
      </Show>
    </span>
  )
}

/** Connect's tooltip where this workspace's links cannot be made from this machine. */
const EXTERNAL_LINK_UNAVAILABLE = 'Link it from the ADEA desktop app'

/**
 * A provider Adea can link an agent from, with none linked yet. The card reads as switched off
 * (dashed, "Not connected" in its top-right corner) so it is never mistaken for an agent,
 * and its one live control is Connect, which opens the connect sheet on that provider.
 */
function ExternalProviderCard(props: {
  provider: ExternalProvider
  name: string
  detail: string
  /** Why Connect cannot link from here (a workspace this machine does not serve), or none. */
  unavailable?: string
  onConnect: (provider: ExternalProvider) => void
}) {
  const titleId = () => `external-provider-card-${props.provider}`
  return (
    <Card
      role="article"
      aria-labelledby={titleId()}
      data-agent-card=""
      data-connected="false"
      data-provider-card=""
      class="min-w-0"
    >
      <CardHeader>
        <div data-agent-corners="">
          <span data-agent-corner="end">
            <Badge variant="outline">Not connected</Badge>
          </span>
        </div>
        <div class="flex min-w-0 flex-col items-center gap-3 text-center">
          <AgentLogo provider={props.provider} />
          <CardTitle id={titleId()} role="heading" aria-level="2" class="max-w-full">
            <span class="block truncate leading-tight" title={props.name}>
              {props.name}
            </span>
          </CardTitle>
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
        <ActionButton
          type="button"
          variant="outline"
          class="min-w-0 flex-1"
          aria-label={`Connect ${props.name}`}
          disabled={props.unavailable !== undefined}
          tooltip={props.unavailable}
          onClick={() => props.onConnect(props.provider)}
        >
          <Link2 aria-hidden="true" />
          <span class="truncate">Connect</span>
        </ActionButton>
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
  /** Why no model can run its turns here yet. */
  blocked: string | undefined
  onMessage: (agent: AgentSummary) => void
  onNewConversation: (agent: AgentSummary, topic: NewConversationRequest) => Promise<void>
  onCustomize: (agent: AgentSummary) => void
  /** Opens the setup of a linked agent that still waits; absent where nothing here can link one. */
  onFinishSetup?: ((agent: AgentSummary) => void) | undefined
}) {
  const agent = () => props.agent()
  const unfinished = () => agent().external?.state === 'pending' && props.onFinishSetup
  const [naming, setNaming] = createSignal(false)
  const [starting, setStarting] = createSignal(false)
  const [startError, setStartError] = createSignal<string | null>(null)
  createNoticeToast(startError, { key: 'agent-start-conversation-error' })
  // The topic form and the buttons it replaces hand the focus to each other.
  let actions!: HTMLElement
  onSettled(() => keepFocus(actions, () => actions.querySelector<HTMLElement>('input, button')))
  // One request per topic asked for: a retry of the same title reuses it, another title never does.
  let pending: NewConversationRequest | undefined
  const role = () => agent().roleSummary ?? 'No role summary yet.'
  const draft = () => agent().lifecycleState === 'draft'
  return (
    <Card
      role="article"
      aria-labelledby={`agent-card-${agent().id}`}
      data-agent-card=""
      class="min-w-0"
    >
      <CardHeader>
        <div data-agent-corners="">
          <Show when={agent().isWorkspaceLead === true}>
            <span data-agent-corner="start">
              <Badge
                variant="subtle"
                title="Workspace lead: made for you, works across all projects, and answers voice and the Virtual view"
              >
                Lead
              </Badge>
            </span>
          </Show>
          <span data-agent-corner="end">
            <Show
              when={agent().external}
              fallback={<AgentStatusBadge agent={agent()} short blocked={props.blocked} />}
            >
              {(external) => {
                const state = () => EXTERNAL_STATES[external().state]
                return (
                  <StatusChip
                    tone={state().tone}
                    label={state().label}
                    detail={`${EXTERNAL_PROVIDER_LABELS[external().provider]}: ${state().detail}`}
                  />
                )
              }}
            </Show>
          </span>
        </div>
        <div class="flex min-w-0 flex-col items-center gap-3 text-center">
          <AgentLogo src={agentOwnImage(agent())} provider={agent().external?.provider} />
          <CardTitle
            id={`agent-card-${agent().id}`}
            role="heading"
            aria-level="2"
            class="max-w-full"
          >
            <span class="block truncate leading-tight" title={agent().name}>
              {agent().name}
            </span>
          </CardTitle>
        </div>
      </CardHeader>
      <CardContent>
        <div class="flex min-w-0 flex-col items-center gap-3">
          <p class="line-clamp-2 min-h-10 text-center text-sm text-muted-foreground" title={role()}>
            {role()}
          </p>
          <Show when={!agent().external && agent().profile.state !== 'available'}>
            <StatusChip
              tone="warning"
              class="max-w-full whitespace-normal"
              label={profileProblem(agent().profile)}
              title={agentProfileStateNotice(agent().profile)}
            />
          </Show>
        </div>
      </CardContent>
      <CardFooter
        ref={(element: HTMLElement) => {
          actions = element
        }}
        class="mt-auto min-w-0"
      >
        <Show
          when={naming()}
          fallback={
            <div
              class="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
              data-agent-actions={draft() ? undefined : ''}
            >
              <Show
                when={!draft()}
                fallback={
                  // A draft takes no turns: it is reviewed and enabled in Customize first.
                  <Button
                    type="button"
                    variant="outline"
                    class="max-w-full flex-1"
                    onClick={() => props.onCustomize(agent())}
                  >
                    <span class="truncate">Review draft</span>
                  </Button>
                }
              >
                <Show
                  when={unfinished()}
                  fallback={
                    <Button
                      type="button"
                      variant="outline"
                      class="max-w-full flex-1"
                      onClick={() => props.onMessage(agent())}
                    >
                      <MessageCircle aria-hidden="true" />
                      <span class="truncate">Open chat</span>
                    </Button>
                  }
                >
                  {(finish) => (
                    <Button
                      type="button"
                      variant="outline"
                      class="max-w-full flex-1"
                      onClick={() => finish()(agent())}
                    >
                      <Link2 aria-hidden="true" />
                      <span class="truncate">Finish setup</span>
                    </Button>
                  )}
                </Show>
              </Show>
              <Show when={!draft()}>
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
              </Show>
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
            // The button that opened it is gone: the topic is typed straight away.
            ref={(form) => queueMicrotask(() => form.querySelector('input')?.focus())}
            class="flex min-w-0 flex-1 flex-col gap-2"
            onSubmit={async (event) => {
              event.preventDefault()
              if (!filled(event.currentTarget, 'topic')) return
              const title = String(new FormData(event.currentTarget).get('topic') ?? '').trim()
              if (!title || starting()) return
              setStarting(true)
              setStartError(null)
              try {
                if (pending?.title !== title)
                  pending = { requestId: createClientRequestId(), title }
                await props.onNewConversation(agent(), pending)
                pending = undefined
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
              aria-label={`Topic for ${agent().name}`}
              placeholder={`Topic for ${agent().name}`}
            />
            <div class="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <Button
                type="submit"
                class="max-w-full flex-1"
                // Not disabled: that would drop the focus of whoever just pressed it.
                aria-disabled={starting() ? 'true' : undefined}
              >
                <Show when={starting()}>
                  <Spinner size="inline" label={false} />
                </Show>
                Start
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={starting()}
                onClick={(event) => {
                  const card = event.currentTarget.closest('[data-agent-card]')
                  setNaming(false)
                  setStartError(null)
                  queueMicrotask(() =>
                    card
                      ?.querySelector<HTMLElement>('button[aria-label^="New conversation with"]')
                      ?.focus()
                  )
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

// Made once: a card drawn anew at each agents read would drop the focus the Connect dialog gives back.
const LINKABLE_PROVIDERS: readonly LinkableProvider<ExternalProvider>[] =
  EXTERNAL_PROVIDERS.flatMap(({ provider, name, detail }) =>
    provider ? [{ provider, name, detail }] : []
  )
// A provider card list per mask of providers whose link is ready, so the cards keep their identity
// and <For> does not reconcile them when a refresh changes only an agent.
const UNCONNECTED_PROVIDERS_BY_MASK = Array.from(
  { length: 1 << LINKABLE_PROVIDERS.length },
  (_, mask) => {
    const unconnected = []
    for (let index = 0; index < LINKABLE_PROVIDERS.length; index++) {
      if ((mask & (1 << index)) === 0) unconnected.push(LINKABLE_PROVIDERS[index]!)
    }
    return unconnected
  }
)

export function AgentRoster(props: Props) {
  const [creating, setCreating] = createSignal(false)
  /** What the connect sheet is open on: a provider's card, or a linked agent that still waits. */
  const [connecting, setConnecting] = createSignal<
    Readonly<{ provider: ExternalProvider; waiting?: AgentSummary }> | undefined
  >()
  const [importing, setImporting] = createSignal(false)
  const models = untrack(() => props.models)
  const modelSetup = models && useModelSetup(models.client, () => models.workspaceId)
  const setup = createMemo(() =>
    props.setup
      ? createAgentSetupService({
          ...props.setup,
          ...(props.profile ? { profile: props.profile } : {}),
        })
      : undefined
  )
  // Keep the opening revision through refetches; a concurrent edit must conflict.
  const [editingAgent, setEditingAgent] = createSignal<AgentSummary | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  // Which opening of each dialog is on screen. A save, archive or create can answer after its
  // dialog was closed, or another one opened: it then changes neither what is open nor its error.
  let customizeOpening = 0
  let createOpening = 0
  const closeCustomize = () => {
    customizeOpening++
    setEditingAgent(null)
  }
  const closeCreate = () => {
    createOpening++
    setCreating(false)
  }
  // One pass over the agents orders them and finds the providers whose link is answered. ADEA's
  // own agents always come first; agents that live with a provider follow them.
  const rosterProjection = createMemo(() => projectAgentRoster(props.agents, LINKABLE_PROVIDERS))
  // Every provider that can be linked from this machine and has no connected link yet gets its
  // own switched-off card after the agents, so the connections Adea supports are in plain sight.
  // Only a link the agent answered through (ready) takes the card away: a link still waiting for
  // its setup keeps it, so the card is never lost to a setup that was started and left.
  // The cards show in every workspace; where this machine cannot link one (a signed-in workspace
  // Adea serves), Connect says so instead of the cards going missing.
  const unconnectedProviders = createMemo(
    () => UNCONNECTED_PROVIDERS_BY_MASK[rosterProjection().linkedProviderMask] ?? LINKABLE_PROVIDERS
  )
  const openConnect = (provider: ExternalProvider) => setConnecting({ provider })
  // The workspace's named model profiles, read each time a form that picks one opens: what was
  // read before may miss a change, or say no Agent uses a profile that was just picked.
  const [modelProfileList, setModelProfileList] = createSignal<ModelProfileList>({
    profiles: [],
    state: 'loading',
  })
  let modelProfileRead = 0
  const readModelProfiles = () => {
    const service = props.modelProfiles
    if (!service) return
    const read = ++modelProfileRead
    const settle = (next: (last: ModelProfileList) => ModelProfileList) => {
      if (read === modelProfileRead) setModelProfileList(next)
    }
    settle((last) => ({ ...last, state: 'loading' }))
    void service.list().then(
      (profiles) => settle(() => ({ profiles, state: 'ready' })),
      () => settle((last) => ({ ...last, state: 'failed' }))
    )
  }
  createNoticeToast(
    () =>
      (creating() || editingAgent()) &&
      modelProfileList().state === 'failed' &&
      'Couldn’t load profiles. Reopen to try again.',
    { key: 'agent-model-profiles-read' }
  )
  const profileManager = () =>
    props.modelProfiles
      ? {
          service: props.modelProfiles,
          list: modelProfileList(),
          onRefused: readModelProfiles,
          onSaved: (profiles: readonly ApiAgentModelProfile[], savedId: string | null) => {
            modelProfileRead++
            setModelProfileList({ profiles, state: 'ready' })
            // Deleting one moved its Agents to the default.
            if (savedId === null) props.onSetupChanged?.()
          },
        }
      : undefined
  const profileList = () => (props.modelProfiles ? modelProfileList() : undefined)
  const agentRows = keyedRows(
    () => rosterProjection().orderedAgents,
    (agent) => agent.id,
    // Not by updatedAt: a deleted named profile and a profile check change an Agent without it.
    sameAgentSummary
  )
  const renderAgent = (agent: Accessor<AgentSummary>) => (
    <AgentRosterCard
      agent={agent}
      blocked={agentSetupBlocked(modelSetup)}
      onMessage={(current) => void props.onMessage(current.id)}
      onNewConversation={(current, topic) => props.onNewConversation(current.id, topic)}
      onFinishSetup={
        props.externalAgents &&
        ((current) =>
          current.external &&
          setConnecting({ provider: current.external.provider, waiting: current }))
      }
      onCustomize={(current) => {
        setError(null)
        readModelProfiles()
        customizeOpening++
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
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <Show when={setup()?.importing}>
            <Button type="button" variant="outline" onClick={() => setImporting(true)}>
              <FileUp aria-hidden="true" />
              Import setup
            </Button>
          </Show>
          <Button
            type="button"
            onClick={() => {
              setError(null)
              readModelProfiles()
              createOpening++
              setCreating(true)
            }}
          >
            <Plus aria-hidden="true" />
            New Agent
          </Button>
        </div>
      </header>
      <Show when={importing() && setup()?.importing}>
        {(service) => (
          <Loading fallback={null}>
            <AgentSetupImportDialog
              service={service()}
              onClose={() => setImporting(false)}
              onImported={() => props.onSetupChanged?.()}
            />
          </Loading>
        )}
      </Show>
      <Show when={connecting() && props.externalAgents}>
        {(service) => (
          <Loading fallback={null}>
            <ExternalAgentConnectDialog
              open
              service={service()}
              provider={connecting()!.provider}
              waiting={connecting()!.waiting}
              onClose={() => {
                setConnecting(undefined)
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
        profiles={agentProfileOptions(undefined, profileList())}
        manage={profileManager()}
        onCancel={closeCreate}
        onSubmit={async (input) => {
          const opening = createOpening
          setError(null)
          try {
            await createOnce('agent', [props.models?.workspaceId, input], (idempotencyKey) =>
              props.onCreate({ ...input, idempotencyKey })
            )
            if (opening === createOpening) closeCreate()
          } catch (cause) {
            if (opening === createOpening) setError(agentProfileActionNotice(cause))
            else
              notifyError(`${input.name.trim()} wasn’t created. Try again.`, {
                key: 'agent-create-error',
              })
          }
        }}
      />
      <Show when={editingAgent()} keyed>
        {(agent) => (
          <AgentCustomizationForm
            agent={agent}
            busy={props.busy}
            error={error()}
            profiles={agentProfileOptions(agent.profile, profileList(), agent.modelProfileId)}
            manage={profileManager()}
            onArchive={async (target) => {
              const opening = customizeOpening
              setError(null)
              try {
                await props.onArchive(target.id)
                if (opening === customizeOpening) closeCustomize()
              } catch {
                if (opening === customizeOpening)
                  setError('Agent could not be archived. Resolve linked constraints and retry.')
                else
                  notifyError(`${target.name} wasn’t archived. Open it and try again.`, {
                    key: 'agent-customize-error',
                  })
              }
            }}
            onCancel={closeCustomize}
            onSubmit={async (target, input, onSaved) => {
              const opening = customizeOpening
              setError(null)
              try {
                await props.onUpdate(target, input, onSaved)
                if (opening === customizeOpening) closeCustomize()
                return true
              } catch (cause) {
                if (opening === customizeOpening) setError(agentProfileActionNotice(cause))
                else
                  notifyError(`${target.name} wasn’t saved. Open it and try again.`, {
                    key: 'agent-customize-error',
                  })
                return false
              }
            }}
            onSave={props.onUpdate}
            projects={props.projects}
            memory={props.memory}
            setup={setup()}
            onEnabled={(enabled) => {
              if (untrack(editingAgent) === enabled) closeCustomize()
              props.onSetupChanged?.()
            }}
            {...(props.notifications ? { notifications: props.notifications } : {})}
            profile={props.profile}
            {...(props.rules ? { rules: props.rules } : {})}
            {...(props.messaging ? { messaging: props.messaging } : {})}
            {...(props.externalAgents ? { externalAgents: props.externalAgents } : {})}
            onExternalAgentsChanged={() => props.onExternalAgentsChanged?.()}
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
              {...(props.externalAgents ? {} : { unavailable: EXTERNAL_LINK_UNAVAILABLE })}
              onConnect={openConnect}
            />
          )}
        </For>
      </div>
      <Show when={!props.agents.length}>
        <Show
          when={!props.loading}
          fallback={<LoadingSkeleton label="Loading agents" shape="cards" />}
        >
          <WorkspaceEmpty
            title="No Agents yet"
            detail="Create an agent, then start a conversation with it."
          />
        </Show>
      </Show>
    </section>
  )
}

/**
 * Whether a form's required field holds more than spaces, which `required` accepts and the server
 * refuses. One that does not is emptied, so the browser says the field is required.
 */
function filled(form: HTMLFormElement, name: 'name' | 'topic'): boolean {
  const field = form.querySelector<HTMLInputElement>(`input[name="${name}"]`)
  if (!field || field.value.trim()) return true
  field.value = ''
  form.reportValidity()
  return false
}

const NAME_POLL_MS = 3_000
/** A run at the provider can take a while; after this the person can simply ask again. */
const NAME_WAIT_MS = 2 * 60_000

/**
 * Asks a linked Agent what its person named it in the provider's app, and puts that in the Name
 * field. Nothing is renamed until the person saves.
 */
function ExternalAgentNameButton(props: {
  agent: AgentSummary
  service: ExternalAgentService
  onName: (name: string) => void
}) {
  const [asking, setAsking] = createSignal(false)
  const closed = new AbortController()
  onCleanup(() => closed.abort())
  const live = () => !closed.signal.aborted
  const provider = () => EXTERNAL_PROVIDER_LABELS[props.agent.external!.provider]
  const ask = async () => {
    const { id, name } = props.agent
    const { service, onName } = props
    const key = 'external-agent-name'
    dismissNotice(key)
    setAsking(true)
    try {
      await service.ping(id)
      const until = Date.now() + NAME_WAIT_MS
      while (live()) {
        const { reportedName } = await service.link(id)
        if (!live()) return
        if (reportedName) return onName(reportedName)
        if (reportedName === null)
          return notifyInfo(`${name} didn’t say what it’s called. Type its name here instead.`, {
            key,
          })
        if (Date.now() >= until) break
        await new Promise((resolve) => setTimeout(resolve, NAME_POLL_MS))
      }
      if (live()) notifyError(`${name} hasn’t answered. Try again later.`, { key })
    } catch {
      if (live()) notifyError(`Couldn’t ask ${name} from this computer.`, { key })
    } finally {
      if (live()) setAsking(false)
    }
  }
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      class="self-start"
      disabled={asking()}
      onClick={() => void ask()}
    >
      <Show when={asking()}>
        <Spinner aria-hidden="true" />
      </Show>
      {asking() ? 'Asking…' : `Use its ${provider()} name`}
    </Button>
  )
}

/** Keeps the image picked in Customize, once the save it belongs to went through. */
function keepImage(agentId: string, picked: string | null) {
  if (picked !== null && !setAgentAvatar(agentId, picked))
    notifyError('Couldn’t keep the image change on this device.', { key: 'agent-image-error' })
}

function AgentCustomizationForm(props: {
  agent: AgentSummary
  busy: boolean
  error: string | null
  profiles: readonly AgentProfileOption[]
  manage?: ModelProfileManager
  onArchive: (agent: AgentSummary) => Promise<void>
  onCancel: () => void
  /** Answers whether it was saved. */
  onSubmit: (
    agent: AgentSummary,
    input: AgentCustomizationInput,
    onSaved: (agent: AgentSummary) => void
  ) => Promise<boolean>
  /** Saves without closing, for a change that comes before another step. */
  onSave: Props['onUpdate']
  projects: readonly ProjectSummary[]
  memory?: AgentMemoryService
  setup?: AgentSetupService
  onEnabled?: (agent: AgentSummary) => void
  notifications?: WorkspaceSettingsProvider
  profile?: AgentProfileService
  rules?: OctyRulesService
  messaging?: MessagingConnectionsService
  readImage?: (file: Blob) => Promise<string>
  /** Where a linked agent's name is asked for and its connection key is read and renewed; absent
   * where nothing is linked. */
  externalAgents?: ExternalAgentService
  onExternalAgentsChanged?: () => void
}) {
  const draft = () => props.agent.lifecycleState === 'draft'
  const [exporting, setExporting] = createSignal(false)
  const [enabling, setEnabling] = createSignal(false)
  // A plain flag, not the signal: a second press in the same turn must see the first one.
  let enablingNow = false
  // The Agent as last saved from this dialog, even by a save that then failed: a retry goes on
  // from there.
  let saved = untrack(() => props.agent)
  const keepSaved = (agent: AgentSummary) => void (saved = agent)
  const enable = async (form: HTMLFormElement) => {
    const service = props.setup?.importing
    if (!service || enablingNow || !form.reportValidity()) return
    const input = submitted(form)
    if (!input) return
    enablingNow = true
    setEnabling(true)
    const agent = props.agent
    const picked = image()
    try {
      const revision = (await props.onSave(saved, input, keepSaved)) ?? saved.revision
      keepImage(agent.id, picked)
      saved = {
        ...saved,
        name: input.name.trim(),
        roleSummary: input.roleSummary ?? undefined,
        characterRef: input.characterRef ?? undefined,
        projectId: input.projectId ?? undefined,
        ...(input.modelProfileId !== undefined
          ? { modelProfileId: input.modelProfileId ?? undefined }
          : {}),
        profile: { ...saved.profile, id: input.profileId, version: input.profileVersion },
        revision,
      } as AgentSummary
    } catch (cause) {
      notifyError(agentProfileActionNotice(cause), { key: 'agent-setup-enable' })
      enablingNow = false
      setEnabling(false)
      return
    }
    try {
      await service.enable(saved)
      notifySuccess(`${saved.name} is on`, { key: 'agent-setup-enable' })
      props.onEnabled?.(agent)
    } catch {
      notifyError('Couldn’t enable this agent. Try again.', {
        key: 'agent-setup-enable',
      })
    } finally {
      enablingNow = false
      setEnabling(false)
    }
  }
  // Profile, Memory and Rules save on their own. Saving the Agent closes the dialog, so it waits
  // while one of them holds something typed and not saved.
  const unsaved = new Map<string, () => boolean>()
  // The chosen Project lives in a signal so a refreshed project list, which rebuilds
  // the native options, keeps the user's choice instead of resetting the select.
  const [projectId, setProjectId] = createSignal(untrack(() => props.agent.projectId ?? ''))
  // The picked image is kept on this device when the form is saved; `null` leaves it as it is.
  const [image, setImage] = createSignal<string | null>(null)
  const [imageFailed, setImageFailed] = createSignal(false)
  createNoticeToast(() => imageFailed() && 'Couldn’t use that image', { key: 'agent-image-error' })
  createNoticeToast(() => props.error, { key: 'agent-customize-error' })
  const [fileInput, setFileInput] = createSignal<HTMLInputElement>()
  const [nameInput, setNameInput] = createSignal<HTMLInputElement>()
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
  /** What the form holds, or nothing while something in it blocks the save. */
  const submitted = (element: HTMLFormElement): AgentCustomizationInput | undefined => {
    if (!filled(element, 'name')) return
    const left = [...unsaved].find(([, check]) => check())
    if (left) {
      notifyError(`Save or discard your changes in ${left[0]} first.`, {
        key: 'agent-customize-error',
      })
      return
    }
    dismissNotice('agent-customize-error')
    const form = new FormData(element)
    const chosen = chosenAgentProfileOption(props.profiles, form.get('profile'))
    // A choice the catalog no longer offers is never swapped for another profile: the
    // select says so and nothing is saved until a current profile is chosen.
    if (!chosen) return
    // Named model profiles leave the runtime pin intact. The Octy option may clear that
    // model override (null) and still switch away from a non-device runtime pin.
    const keep =
      typeof chosen.modelProfileId === 'string' ||
      chosen.value === selectedAgentProfileOption(props.profiles, saved.profile).value
    return {
      avatarRef: props.agent.avatarRef ?? null,
      characterRef: String(form.get('characterRef') ?? '').trim() || null,
      name: String(form.get('name') ?? ''),
      profileId: keep ? saved.profile.id : chosen.profileId,
      profileVersion: keep ? saved.profile.version : chosen.profileVersion,
      roleSummary: String(form.get('roleSummary') ?? '').trim() || null,
      projectId: String(form.get('projectId') ?? '').trim() || null,
      ...(chosen.modelProfileId !== undefined ? { modelProfileId: chosen.modelProfileId } : {}),
    }
  }
  return (
    <ModalDialog
      open
      onClose={() => props.onCancel()}
      title={`Customize ${props.agent.name}`}
      class="max-w-xl grid-cols-1"
    >
      <form
        class="conventional-agent-customization flex min-w-0 flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          const input = submitted(event.currentTarget)
          if (!input) return
          const agentId = props.agent.id
          const picked = image()
          void props.onSubmit(saved, input, keepSaved).then((done) => {
            if (done) keepImage(agentId, picked)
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
          <span class="ml-auto">
            <AgentStatusBadge agent={props.agent} />
          </span>
        </div>
        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <FormField label="Name">
            <Input
              ref={setNameInput}
              name="name"
              required
              maxlength={120}
              value={props.agent.name}
            />
            <Show when={props.agent.external?.state === 'ready' && props.externalAgents}>
              {(service) => (
                <ExternalAgentNameButton
                  agent={props.agent}
                  service={service()}
                  onName={(name) => {
                    const input = nameInput()
                    if (input) input.value = name
                  }}
                />
              )}
            </Show>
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
            selected={selectedAgentProfileOption(
              props.profiles,
              props.agent.profile,
              props.agent.modelProfileId
            )}
            manage={props.manage}
          />
        </div>
        <Show when={props.agent.external && props.agent.external.state !== 'revoked'}>
          <Show when={props.externalAgents}>
            {(service) => (
              <Loading fallback={null}>
                <AgentConnectionKeySection
                  agent={props.agent}
                  service={service()}
                  onRenewed={() => props.onExternalAgentsChanged?.()}
                />
              </Loading>
            )}
          </Show>
        </Show>
        {/* Sections in the canvas order: Profile, Skills, Rules, Memory, Notifications, Channels;
            Export setup is the footer's. */}
        <Show when={props.agent.profileSettings && props.profile}>
          {(profile) => (
            <AgentProfileSection
              agent={props.agent}
              service={profile()}
              onUnsaved={(check) => void unsaved.set('Profile', check)}
            />
          )}
        </Show>
        {/* Rules apply to the turns this machine's Pi host runs: the Octy lead profile's. */}
        <Show
          when={
            isDeviceLeadProfilePin({
              profileId: props.agent.profile.id,
              profileVersion: props.agent.profile.version,
            }) && props.rules
          }
        >
          {(rules) => (
            <AgentRulesSection
              agent={props.agent}
              service={rules()}
              onUnsaved={(check) => void unsaved.set('Rules', check)}
            />
          )}
        </Show>
        <Show when={props.agent.keepsMemory && props.memory}>
          {(memory) => (
            <AgentMemorySection
              agent={props.agent}
              service={memory()}
              onUnsaved={(check) => void unsaved.set('Memory', check)}
            />
          )}
        </Show>
        <Show when={!props.agent.external && props.notifications}>
          {(settings) => <AgentNotificationsSection agent={props.agent} settings={settings()} />}
        </Show>
        <Show when={!props.agent.external && props.messaging}>
          {(messaging) => <AgentChannelsSection agent={props.agent} service={messaging()} />}
        </Show>
        <div class="flex flex-wrap items-center gap-3">
          <Show when={draft() && props.setup?.importing}>
            <Button
              type="button"
              disabled={props.busy || enabling()}
              onClick={(event) => {
                const form = event.currentTarget.form
                if (form) void enable(form)
              }}
            >
              <Show when={enabling()}>
                <Spinner size="inline" label={false} />
              </Show>
              Enable
            </Button>
          </Show>
          <Button type="submit" variant={draft() ? 'outline' : 'default'} disabled={props.busy}>
            <Show when={props.busy}>
              <Spinner size="inline" label={false} />
            </Show>
            Save changes
          </Button>
          <Show when={props.setup && !props.agent.external}>
            <Button type="button" variant="outline" onClick={() => setExporting(true)}>
              <Download aria-hidden="true" />
              Export setup
            </Button>
          </Show>
          {/* The workspace always keeps its lead: the server refuses to archive it. */}
          <Show when={!props.agent.isWorkspaceLead}>
            <AlertDialog>
              <AlertDialogTrigger as={Button} type="button" variant="outline" disabled={props.busy}>
                {draft() ? 'Discard draft' : 'Archive Agent'}
              </AlertDialogTrigger>
              <AlertDialogContent class="grid-cols-1">
                <AlertDialogHeader class="min-w-0">
                  <AlertDialogTitle>
                    <span class="block truncate" title={props.agent.name}>
                      {draft() ? `Discard ${props.agent.name}` : `Archive ${props.agent.name}`}
                    </span>
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {draft()
                      ? 'Discard this draft? Nothing else changes, including the agent it came from.'
                      : 'Archive this Agent? Durable conversations and history remain linked to its stable identity.'}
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
                    {draft() ? 'Discard draft' : 'Confirm archive'}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </Show>
        </div>
      </form>
      <Show when={exporting() && props.setup}>
        {(service) => (
          <Loading fallback={null}>
            <AgentSetupExportDialog
              agent={props.agent}
              service={service()}
              onClose={() => setExporting(false)}
            />
          </Loading>
        )}
      </Show>
    </ModalDialog>
  )
}

function AgentCreateDialog(props: {
  open: boolean
  busy: boolean
  error: string | null
  profiles: readonly AgentProfileOption[]
  manage?: ModelProfileManager
  onCancel: () => void
  onSubmit: (input: Omit<Parameters<Props['onCreate']>[0], 'idempotencyKey'>) => Promise<void>
}) {
  const formId = 'agent-create-form'
  createNoticeToast(() => props.open && props.error, { key: 'agent-create-error' })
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
          if (!filled(event.currentTarget, 'name')) return
          const form = new FormData(event.currentTarget)
          const chosen = chosenAgentProfileOption(props.profiles, form.get('profile'))
          // A profile that disappeared after it was chosen blocks the create; see the select.
          if (!chosen) return
          void props.onSubmit({
            name: String(form.get('name') ?? ''),
            profileId: chosen.profileId,
            profileVersion: chosen.profileVersion,
            roleSummary: String(form.get('roleSummary') ?? ''),
            ...(chosen.modelProfileId ? { modelProfileId: chosen.modelProfileId } : {}),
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
        <AgentProfileSelect
          options={props.profiles}
          selected={props.profiles[0] ?? OCTY_PROFILE_OPTION}
          manage={props.manage}
        />
      </form>
    </ModalDialog>
  )
}

/** Where the Profile picker creates and edits the workspace's named model profiles (#437). */
type ModelProfileManager = Readonly<{
  service: AgentModelProfilesService
  list: ModelProfileList
  /** Reads the list again, so a profile changed elsewhere opens as it is now. */
  onRefused: () => void
  onSaved: (profiles: readonly ApiAgentModelProfile[], savedId: string | null) => void
}>

const AgentModelProfileDialog = lazy(
  () =>
    import('./agent-model-profile-dialog').then((module) => ({
      default: module.AgentModelProfileDialog,
    })),
  { dismiss: (props) => props.onClose() }
)

/** The Agent's profile, picked by name from Octy and the workspace's approved profiles. */
function AgentProfileSelect(props: {
  options: readonly AgentProfileOption[]
  selected: AgentProfileOption
  manage?: ModelProfileManager | undefined
}) {
  // Seeded once: a refreshed catalog must not undo the person's pick.
  const [selected, setSelected] = createSignal<AgentProfileOption>(untrack(() => props.selected))
  // The named profile being edited, or `new`; the dialog picks what it saved.
  const [dialog, setDialog] = createSignal<'new' | ApiAgentModelProfile>()
  // Which opening of the dialog is on screen: a save can answer after it was closed.
  let dialogOpening = 0
  const openDialog = (next: 'new' | ApiAgentModelProfile | undefined) => {
    dialogOpening++
    setDialog(next)
  }
  const [pendingPick, setPendingPick] = createSignal<string | null>()
  // A profile saved in the dialog is picked once the refreshed list offers it; a deleted one
  // falls back to the default.
  createEffect(
    () => [pendingPick(), props.options] as const,
    ([pick, options]) => {
      if (pick === undefined) return
      const option =
        pick === null ? options[0] : options.find((candidate) => candidate.modelProfileId === pick)
      if (!option) return
      setSelected(option)
      setPendingPick(undefined)
    }
  )
  // Edited only as just read, so Delete never counts its Agents from an older list.
  const editable = () => {
    const list = props.manage?.list
    const id = selected().modelProfileId
    return list?.state === 'ready' && id
      ? list.profiles.find((profile) => profile.id === id)
      : undefined
  }
  // The catalog can drop or supersede the chosen version after it was picked.
  const offered = () => props.options.find((option) => option.value === selected().value)
  const missing = () => !offered()
  // A profile picked while the list was still unread has no name of its own: once the list says it
  // is gone, "Loading…" would say otherwise.
  const shown = createMemo(
    () => offered() ?? (selected().unread ? { ...selected(), label: 'Unavailable' } : selected())
  )
  return (
    <FormField
      label="Profile"
      error={
        missing()
          ? `${selected().unread ? 'This profile' : selected().label} is no longer available. Choose another profile.`
          : undefined
      }
    >
      <Input type="hidden" name="profile" value={selected().value} />
      <Select<AgentProfileOption>
        options={[...props.options]}
        value={shown()}
        onChange={(option) => option && setSelected(option)}
        optionValue="value"
        optionTextValue="label"
        itemComponent={(item) => (
          <SelectItem item={item.item} class="[&>div]:min-w-0">
            <span class="flex min-w-0 items-baseline gap-2">
              <span class="max-w-full shrink-0 truncate">{item.item.rawValue.label}</span>
              <span class="min-w-0 truncate text-xs text-muted-foreground">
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
                  <span class="max-w-full shrink-0 truncate">{option().label}</span>
                  <span class="min-w-0 truncate text-xs text-muted-foreground">
                    {option().detail}
                  </span>
                </span>
              )
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectContent />
      </Select>
      <Show when={props.manage}>
        {(manage) => (
          <div class="flex flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" size="xs" onClick={() => openDialog('new')}>
              <Plus aria-hidden="true" />
              New profile
            </Button>
            <Show when={editable()}>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => openDialog(editable())}
              >
                <Pencil aria-hidden="true" />
                Edit profile
              </Button>
            </Show>
            <Show when={dialog()}>
              {(open) => {
                const opening = dialogOpening
                return (
                  <Loading fallback={null}>
                    <AgentModelProfileDialog
                      service={manage().service}
                      {...(open() === 'new' ? {} : { profile: open() as ApiAgentModelProfile })}
                      onClose={() => openDialog(undefined)}
                      onRefused={manage().onRefused}
                      onSaved={(profiles, savedId) => {
                        manage().onSaved(profiles, savedId)
                        if (opening !== dialogOpening) return
                        setPendingPick(savedId)
                        openDialog(undefined)
                      }}
                    />
                  </Loading>
                )
              }}
            </Show>
          </div>
        )}
      </Show>
    </FormField>
  )
}
