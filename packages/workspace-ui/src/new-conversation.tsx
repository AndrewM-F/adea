import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  keptData,
  settledData,
  useArtifactOlderPages,
  useWorkspaceMembersQuery,
} from '@adea-ai/data'
import {
  useModelConnectionsQuery,
  useWorkspaceModelDefaultsQuery,
} from '@adea-ai/data/model-connections'
import type {
  ApiModelChoice,
  ApiModelFundingSource,
  ApiModelThinkingLevel,
} from '@adea-ai/api-client/model-connections'
import type { AgentSummary, ArtifactSummary, ProjectSummary } from '@adea-ai/types'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { modelDisplayName, providerName } from '@adea-ai/types/model-providers'
import { ComposerEffortPill, ComposerMenuPill } from '@adea-ai/dev-view/chat/composer-controls'
import { Button } from '@adea-ai/ui/components/ui/button'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { Bot, Folder, Link } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  flush,
  For,
  onCleanup,
  Show,
  untrack,
  type Accessor,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { AgentAvatarMark, agentAvatarSrc } from './agent-avatars'
import { readCostLatencyPreference } from './cost-latency-preference'
import { canManageGroup, outsideAgentNotice } from './group-audience-model'
import { HarnessMark } from './harness-mark'
import type { LeadRequestedChoices } from './lead-model-request'
import { octyDefaultPayer } from './octy-payer'
import { rankSelectableModels } from './lead-model-ranking'
import { accountLabel } from './lead-payer'
import {
  leadEffortLevel,
  projectSelectableModels,
  roleModelChoice,
  type SelectableModel,
} from './lead-model-state'
import { WorkspaceMachinePicker } from './machine-picker'
import {
  AgentGoneError,
  composerFailureMessage,
  MessageComposer,
  type ComposerSubmission,
} from './message-composer'
import { MessageRow } from './message-row'
import { ModelSetupLine, useModelSetup } from './model-setup'
import { copyPromptLink } from './prompt-link-copy'
import { PromptSuggestions } from './prompt-templates-ui'
import { ProviderMark } from './provider-mark'
import {
  modelChoiceId,
  NEW_CONVERSATION_DRAFT,
  NEW_CONVERSATION_SUGGESTIONS,
  groupStartSubmission,
  nextOctyWelcome,
} from './new-conversation-model'
import type { VoiceClient } from '@adea-ai/app-framework/voice'

import {
  CachedMenuSearch,
  EMPTY_AGENTS,
  EMPTY_ARTIFACTS,
  EMPTY_MEMBERS,
  EMPTY_PEOPLE,
  EMPTY_PROJECT_DIRECTORY,
  EMPTY_STRINGS,
  createMemberPeopleCache,
  groupChoicesExcluding,
  pickedModelFallback,
  projectAgentDirectory,
  projectGroupAudience,
  projectProjectDirectory,
  reconcileSelectableModels,
  sameItemList,
  selectableModelKey,
  type AgentDirectory,
  type GroupAudienceProjection,
  type PersonRow,
  type ProjectDirectory,
} from './new-conversation-support'

const DEFAULT_MODEL = 'workspace-default'
const NO_PROJECT = ''
const DEFAULT_MODEL_OPTION: ModelOption = {
  id: DEFAULT_MODEL,
  label: 'Default',
  provider: 'Automatic',
  description: 'The workspace’s lead model setup decides.',
}
type ProjectMenuChoice = Readonly<{ id: string; name: string }>
const projectMenuSearchText = (choice: ProjectMenuChoice) => choice.name
type TalkingChoice = Readonly<{ name: string; roleSummary?: string }>

/** The lead conversation's marks: the workspace default runs on Pi Durable, so it wears Pi's. */
const providerIcon = (provider: string, providerId = provider) =>
  provider === 'Automatic' ? (
    <HarnessMark harnessId="pi" name="Pi Durable" class="size-4" />
  ) : (
    <ProviderMark providerId={providerId} name={provider} class="size-4" />
  )

export type NewConversationStart = Readonly<{
  agentId: string
  /**
   * Every Agent of a new group, the one talked to first; absent for a conversation with one Agent.
   * The opening message addresses them all.
   */
  groupAgentIds?: readonly string[]
  /** The coworkers a new group starts with, beside the person starting it. */
  groupUserIds?: readonly string[]
  /** The active project the conversation starts in; absent starts it outside any project. */
  projectId?: string
  /** The model the lead runs on, picked or by default; absent for another Agent or a group. */
  leadModel?: Readonly<{
    provider: string
    providerModel: string
    fundingSource: ApiModelFundingSource
    thinkingLevel?: ApiModelThinkingLevel
  }>
  requestedChoices: LeadRequestedChoices
  submission: ComposerSubmission
}>

/** One bottom-bar pill: the shared composer pill, its menu drawn here. */
function ComposerPill(props: {
  children: JSX.Element
  icon: JSX.Element
  label: string
  title: string
  value: string
}) {
  return (
    <span class="contents" data-new-conversation-pill={props.label}>
      <ComposerMenuPill
        label={props.label}
        title={props.title}
        text={props.value}
        icon={props.icon}
      >
        {props.children}
      </ComposerMenuPill>
    </span>
  )
}

function TalkingToMenuContents(props: {
  shown: Accessor<readonly (AgentSummary | PersonRow)[]>
  choices: Accessor<readonly AgentSummary[]>
  groupChoices: Accessor<readonly AgentSummary[]>
  people: Accessor<readonly PersonRow[]>
  agentId: Accessor<string | undefined>
  defaultAgentId: Accessor<string | undefined>
  alsoIds: Accessor<ReadonlySet<string>>
  onChoose: (id: string) => void
  onToggle: (id: string, checked: boolean) => void
}) {
  const choiceSet = createMemo(() => new Set(props.choices()))
  const groupChoiceSet = createMemo(() => new Set(props.groupChoices()))
  const peopleSet = createMemo(() => new Set(props.people()))
  // The search result is already in choices-then-people order; narrow it by the stable catalogs
  // instead of rescanning every catalog and building the shown Set on each keystroke.
  const shownChoices = createMemo(
    () => {
      const members = choiceSet()
      return props.shown().filter((item): item is AgentSummary => members.has(item as AgentSummary))
    },
    { equals: sameItemList }
  )
  const shownGroupChoices = createMemo(
    () => {
      const members = groupChoiceSet()
      return shownChoices().filter((choice) => members.has(choice))
    },
    { equals: sameItemList }
  )
  const shownPeople = createMemo(
    () => {
      const members = peopleSet()
      return props.shown().filter((item): item is PersonRow => members.has(item as PersonRow))
    },
    { equals: sameItemList }
  )
  const isDefault = (choice: AgentSummary) => choice.id === props.defaultAgentId()
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel>Who you’re talking to</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={props.agentId() ?? ''}
          onChange={(id: string) => props.onChoose(id)}
        >
          <For each={shownChoices()} keyed={(choice) => choice.id}>
            {(choice) => (
              <DropdownMenuRadioItem value={choice().id}>
                <span class="flex min-w-0 flex-col">
                  <span class="truncate">{choice().name}</span>
                  <Show when={isDefault(choice()) || choice().roleSummary}>
                    <span class="text-muted-foreground truncate text-xs">
                      {isDefault(choice()) ? 'Default' : choice().roleSummary}
                    </span>
                  </Show>
                </span>
              </DropdownMenuRadioItem>
            )}
          </For>
        </DropdownMenuRadioGroup>
      </DropdownMenuGroup>
      <Show when={shownGroupChoices().length}>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Also in this conversation</DropdownMenuLabel>
          <For each={shownGroupChoices()} keyed={(choice) => choice.id}>
            {(choice) => (
              <DropdownMenuCheckboxItem
                checked={props.alsoIds().has(choice().id)}
                closeOnSelect={false}
                onChange={(checked) => props.onToggle(choice().id, checked)}
              >
                <span class="truncate">{choice().name}</span>
              </DropdownMenuCheckboxItem>
            )}
          </For>
        </DropdownMenuGroup>
      </Show>
      <Show when={shownPeople().length}>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>With coworkers</DropdownMenuLabel>
          <For each={shownPeople()} keyed={(person) => person.id}>
            {(person) => (
              <DropdownMenuCheckboxItem
                checked={props.alsoIds().has(person().id)}
                closeOnSelect={false}
                onChange={(checked) => props.onToggle(person().id, checked)}
              >
                <span class="truncate">{person().name}</span>
              </DropdownMenuCheckboxItem>
            )}
          </For>
        </DropdownMenuGroup>
      </Show>
    </>
  )
}

/**
 * New conversation: an empty chat with the workspace lead (Octy). Nothing exists on the server until the
 * first message is sent; sending creates the conversation with the chosen Agent and hands the message to
 * it, so the person is never asked to name or configure a conversation before saying anything.
 */
export function NewConversationSurface(props: {
  agents: readonly AgentSummary[]
  artifacts: readonly ArtifactSummary[]
  client: AgentHqApiClient
  currentUserId?: string
  draft: string
  /**
   * How the surface was asked for, a new object each time: `agentId` is the Agent it starts with
   * (the sidebar's menu, an Agent card's Open chat), absent for the default.
   */
  start?: Readonly<{ agentId?: string }>
  onDraftChange: (value: string) => void
  /** `left` tells whether the person has gone elsewhere since they sent the first message. */
  onStart: (start: NewConversationStart, left: () => boolean) => Promise<void>
  /** Reads the Agents again, once, after a first message was refused. */
  refreshAgents?: () => Promise<void>
  projects: readonly ProjectSummary[]
  /** The shareable web URL for a prompt link payload; absent hides Copy prompt link. */
  promptLinkUrl?: (payload: string) => string
  voice?: VoiceClient
  workspaceId: string
}) {
  const artifactPager = useArtifactOlderPages(props.client, () => props.workspaceId)
  const agentDirectory = createMemo<AgentDirectory>((previous) =>
    projectAgentDirectory(previous, props.agents)
  )
  const choices = () => agentDirectory().choices
  const defaultAgentId = createMemo(() => choices()[0]?.id)
  const [chosenAgentId, setChosenAgentId] = createSignal<string>()
  // Starting again (the sidebar's New conversation menu) replaces a pick made here.
  createEffect(
    () => props.start,
    () => setChosenAgentId(undefined)
  )
  // The Agents talked to here. One archived meanwhile leaves nobody until the person picks again:
  // what was written for it never goes to another Agent.
  const talkedTo = new Set<string>()
  const agent = createMemo(() => {
    const asked = chosenAgentId() ?? props.start?.agentId
    const found = asked === undefined ? undefined : agentDirectory().choiceById.get(asked)
    if (found) talkedTo.add(found.id)
    return found ?? (asked && talkedTo.has(asked) ? undefined : choices()[0])
  })
  // This machine's own workspace can start a group: several of its Agents in one conversation. In a
  // signed-in workspace its owners and admins can, with coworkers too, as in Add people or agents.
  const keptHere = createMemo(() => props.client.hasLocalAgent(props.workspaceId))
  const membersQuery = useWorkspaceMembersQuery(props.client, () =>
    keptHere() ? undefined : props.workspaceId
  )
  const members = createMemo(() => settledData(membersQuery)?.members ?? EMPTY_MEMBERS, {
    lazy: true,
  })
  const startsGroups = createMemo(
    () => keptHere() || canManageGroup(members(), props.currentUserId),
    { lazy: true }
  )
  const groupAudience = createMemo<GroupAudienceProjection>((previous) =>
    projectGroupAudience(previous, choices(), props.currentUserId)
  )
  const groupChoices = createMemo(() => {
    const first = agent()
    if (!startsGroups() || !first) return EMPTY_AGENTS
    const audience = groupAudience()
    // A conversation with an outside agent that cannot be in a group stays with it alone.
    if (!audience.eligibleSet.has(first)) return EMPTY_AGENTS
    return groupChoicesExcluding(audience, first)
  })
  const peopleCache = createMemberPeopleCache()
  const people = createMemo(() => {
    const first = agent()
    if (keptHere() || !startsGroups() || !first) return EMPTY_PEOPLE
    if (!groupAudience().eligibleSet.has(first)) return EMPTY_PEOPLE
    return peopleCache.read(members(), props.currentUserId)
  })
  const [alsoIds, setAlsoIds] = createSignal<readonly string[]>([])
  const alsoIdSet = createMemo(() => new Set(alsoIds()))
  const also = createMemo(
    () => {
      const selected = alsoIdSet()
      return groupChoices().filter(({ id }) => selected.has(id))
    },
    { equals: sameItemList }
  )
  const alsoPeople = createMemo(
    () => {
      const selected = alsoIdSet()
      return people().filter(({ id }) => selected.has(id))
    },
    { equals: sameItemList }
  )
  const toggleAlso = (id: string, checked: boolean) =>
    setAlsoIds((current) => [...current.filter((other) => other !== id), ...(checked ? [id] : [])])
  const grouped = createMemo(() => also().length > 0 || alsoPeople().length > 0)
  // What an outside agent's provider gets from a group, said before the group exists.
  const outsideAgents = createMemo(
    () => {
      if (keptHere() || !grouped()) return EMPTY_AGENTS
      const first = agent()
      if (!first) return EMPTY_AGENTS
      let outside: AgentSummary[] | undefined
      if (first.external) outside = [first]
      for (const candidate of also()) {
        if (!candidate.external) continue
        if (!outside) outside = []
        outside.push(candidate)
      }
      return outside ?? EMPTY_AGENTS
    },
    { equals: sameItemList }
  )
  const isLead = createMemo(() => agent()?.isWorkspaceLead === true && !grouped())
  const [leadPick, setLeadPick] = createSignal<ApiModelChoice>()
  // Model choices exist only for the lead; another Agent runs on its own profile.
  const inventory = useModelConnectionsQuery(props.client, () => props.workspaceId, isLead)
  const inventoryData = createMemo(() => keptData(inventory))
  const selectableModels = createMemo<readonly SelectableModel[]>((previous) =>
    reconcileSelectableModels(previous, projectSelectableModels(inventoryData()))
  )
  const models = createMemo(() =>
    rankSelectableModels(selectableModels(), readCostLatencyPreference())
  )
  // Why the lead has no model (Pi Roam isn't running, no provider yet), with its one-click fix.
  const setup = useModelSetup(props.client, () => props.workspaceId)
  const setupFooter = createMemo(
    () => {
      const action = isLead() ? setup.block()?.action : undefined
      return action
        ? { label: action.label, onSelect: () => void setup.run(action.kind) }
        : undefined
    },
    { lazy: true }
  )
  type ModelPresentation = Readonly<{
    options: ModelOption[]
    providerIds: ReadonlyMap<string, string>
    choiceById: ReadonlyMap<string, ApiModelChoice>
    optionsById: Map<string, ModelOption>
  }>
  /** Model menu options, provider marks and the pick lookup, built once per models change. */
  const modelPresentation = createMemo<ModelPresentation>((previous) => {
    const options: ModelOption[] = [DEFAULT_MODEL_OPTION]
    const providerIds = new Map<string, string>()
    const choiceById = new Map<string, ApiModelChoice>()
    const optionsById = new Map<string, ModelOption>()
    for (const model of models()) {
      const id = modelChoiceId(model.choice)
      const provider = providerName(model.provider)
      providerIds.set(provider, model.provider)
      if (!choiceById.has(id)) choiceById.set(id, model.choice)
      const label = modelDisplayName(model.choice.providerModel)
      const description = accountLabel(model)
      const cached = previous?.optionsById.get(id)
      const option =
        cached &&
        cached.label === label &&
        cached.provider === provider &&
        cached.description === description
          ? cached
          : { id, label, provider, description }
      optionsById.set(id, option)
      options.push(option)
    }
    const block = setup.block()
    if (block)
      options.push({
        id: `setup:${block.kind}`,
        label: block.text,
        provider: 'Setup',
        // The label is the reason: naming it again would show it twice in the row.
        disabledReason: '',
      })
    return { options, providerIds, choiceById, optionsById }
  })
  /** Provider names back to ids, for the marks. */
  const providerIds = () => modelPresentation().providerIds
  const modelOptions = () => modelPresentation().options
  const selectableByChoice = createMemo(
    () => {
      const map = new Map<string, SelectableModel>()
      for (const model of selectableModels()) {
        const key = selectableModelKey(model.choice)
        if (!map.has(key)) map.set(key, model)
      }
      return map
    },
    { lazy: true }
  )
  // The pick on the connection that serves it now (its provider's key may have been replaced).
  const chosenModel = createMemo(() => {
    const pick = leadPick()
    if (!pick) return undefined
    const exact = selectableByChoice().get(selectableModelKey(pick))
    if (exact) return exact
    return pickedModelFallback(selectableModels(), inventoryData(), pick) ?? undefined
  })
  /** What the pill names is what is sent: a pick that is gone reads as Default again. */
  const leadChoice = createMemo(() => {
    const model = chosenModel()
    return model ? modelChoiceId(model.choice) : DEFAULT_MODEL
  })
  const setLeadChoice = (id: string) => setLeadPick(modelPresentation().choiceById.get(id))
  // Reasoning: always a real level, pre-selected from the workspace default's level or Pi's own.
  const defaults = useWorkspaceModelDefaultsQuery(props.client, () => props.workspaceId)
  const workspaceDefaults = createMemo(
    () => {
      const page = keptData(defaults)
      return page?.availability === 'available' ? page.defaults : undefined
    },
    { lazy: true }
  )
  const defaultLeadModel = createMemo(
    () => {
      const choice = roleModelChoice(workspaceDefaults(), 'lead')
      if (!choice) return null
      return selectableByChoice().get(selectableModelKey(choice)) ?? null
    },
    { lazy: true }
  )
  const effectiveModel = () => chosenModel() ?? defaultLeadModel()
  // No default the lead can run on (none saved yet, or it is not ready): start on the first ready
  // model rather than "Default", which would send a turn refused with "Nothing ran".
  createEffect(
    () =>
      isLead() &&
      leadChoice() === DEFAULT_MODEL &&
      inventoryData() &&
      !defaults.isFetching &&
      keptData(defaults)?.availability === 'available' &&
      !defaultLeadModel() &&
      models().length > 0
        ? modelChoiceId(models()[0]!.choice)
        : undefined,
    (first) => {
      if (first && leadChoice() === DEFAULT_MODEL) setLeadChoice(first)
    }
  )
  const [chosenEffort, setChosenEffort] = createSignal<ApiModelThinkingLevel>()
  const effort = createMemo(
    () =>
      leadEffortLevel(
        effectiveModel()?.thinkingLevels,
        chosenEffort(),
        chosenModel() ? undefined : workspaceDefaults()?.lead?.thinkingLevel
      ),
    { lazy: true }
  )
  const effortChoices = createMemo(
    () =>
      (effectiveModel()?.thinkingLevels ?? EMPTY_STRINGS).map((id) => ({
        id,
        label: id === 'xhigh' ? 'Extra high' : id[0]!.toUpperCase() + id.slice(1),
      })),
    { lazy: true, equals: sameItemList }
  )
  // Who pays: the machine's default from Settings › Machines › Octy, sent with the first message
  // and enforced by Adea at prepare.
  const payer = () => (isLead() ? octyDefaultPayer(props.workspaceId) : undefined)
  // Where it starts: one of the workspace's active projects, or none. This machine's own
  // workspaces keep their topics outside projects.
  const projectDirectory = createMemo<ProjectDirectory>((previous) =>
    keptHere()
      ? EMPTY_PROJECT_DIRECTORY
      : projectProjectDirectory(previous?.local ? undefined : previous, props.projects)
  )
  const projectChoices = () => projectDirectory().choices
  const [chosenProjectId, setChosenProjectId] = createSignal<string>(NO_PROJECT)
  const project = () => projectDirectory().byId.get(chosenProjectId())
  const projectMenuItems = createMemo<readonly ProjectMenuChoice[]>(
    () => [{ id: NO_PROJECT, name: 'No project' }, ...projectChoices()],
    { lazy: true }
  )
  const requestedChoices = (): LeadRequestedChoices => {
    // A picked level pins the model it runs on, as the conversation composer does.
    const picked = chosenEffort()
    const level =
      isLead() && picked && effectiveModel()?.thinkingLevels?.includes(picked) ? picked : undefined
    const model = isLead() ? (level ? effectiveModel() : chosenModel()) : undefined
    const fundingSource = payer()
    return {
      ...(model ? { lead: level ? { ...model.choice, thinkingLevel: level } : model.choice } : {}),
      ...(fundingSource ? { payer: fundingSource } : {}),
    }
  }
  const leadModel = (): NewConversationStart['leadModel'] => {
    const model = isLead() ? effectiveModel() : undefined
    if (!model) return undefined
    const thinkingLevel = effort()
    return {
      provider: model.provider,
      providerModel: model.choice.providerModel,
      fundingSource: model.fundingSource,
      ...(thinkingLevel ? { thinkingLevel } : {}),
    }
  }
  let textarea: HTMLTextAreaElement | undefined
  let focusedAtOpen: Element | null = null
  // The composer is disabled, and so takes no focus, until there is an Agent to write to. It gets
  // the keyboard then, unless the person moved on meanwhile.
  createEffect(
    () => Boolean(agent()),
    (ready) => {
      if (!ready) return
      queueMicrotask(() => {
        const focused = document.activeElement
        if (!focused || focused === document.body || focused === focusedAtOpen) textarea?.focus()
      })
    },
    { defer: true }
  )
  let left = false
  onCleanup(() => {
    left = true
  })
  /** Why a first message failed: a refused one may be for an Agent archived in another window. */
  const startFailure = async (
    error: unknown,
    agentId: string,
    asked: readonly AgentSummary[],
    refresh: (() => Promise<void>) | undefined
  ) => {
    const status = (error as { status?: unknown } | undefined)?.status
    if (!refresh || typeof status !== 'number' || status < 400 || status >= 500) return error
    const home = props.workspaceId
    await refresh().catch(() => undefined)
    if (props.workspaceId !== home) return error
    flush()
    const listed = choices()
    const listedById = agentDirectory().choiceById
    const gone = asked.find(({ id }) => !listedById.has(id))
    if (!gone || !listed.length) return error
    // The default Agent was not picked by name: it is held here all the same.
    if (gone.id === agentId) {
      talkedTo.add(gone.id)
      setChosenAgentId(gone.id)
    }
    return new AgentGoneError(gone.name)
  }
  const start = (input: NewConversationStart) => {
    const ids = input.groupAgentIds ?? [input.agentId]
    const idsSet = ids.length > 1 ? new Set(ids) : undefined
    const sourceAgents = props.agents
    const refresh = props.refreshAgents
    return props
      .onStart(input, () => left)
      .catch(async (cause: unknown) => {
        const asked = idsSet
          ? sourceAgents.filter(({ id }) => idsSet.has(id))
          : sourceAgents.filter(({ id }) => id === input.agentId)
        const error = await startFailure(cause, input.agentId, asked, refresh)
        // The composer says why while it is shown; once it was left nothing would.
        if (left)
          notifyError(composerFailureMessage(error), {
            key: `composer-not-sent:${NEW_CONVERSATION_DRAFT}`,
            description: 'New conversation',
          })
        throw error
      })
  }

  const name = createMemo(() => {
    const first = agent()
    if (!first) return 'an Agent'
    let label = first.name
    for (const entry of also()) label += `, ${entry.name}`
    for (const entry of alsoPeople()) label += `, ${entry.name}`
    return label
  })
  const talkingTextCache = new WeakMap<object, string>()
  const talkSearchText = (choice: TalkingChoice) => {
    let text = talkingTextCache.get(choice)
    if (text === undefined) {
      text = `${choice.name} ${choice.roleSummary ?? ''}`
      talkingTextCache.set(choice, text)
    }
    return text
  }
  const talkingToItems = createMemo(() => [...choices(), ...people()], { lazy: true })
  const submissionContext = () => {
    let selected = ''
    for (const entry of also()) selected += `${selected ? ',' : ''}${entry.id}`
    for (const entry of alsoPeople()) selected += `${selected ? ',' : ''}${entry.id}`
    return `${agent()?.id ?? ''}|${selected}|${leadChoice()}|${chosenEffort() ?? ''}|${payer() ?? ''}|${project()?.id ?? ''}`
  }
  // Octy greets each new conversation, as its own message. Drawn here only: it is not stored and
  // never sent to the model.
  const welcomeText = untrack(() => nextOctyWelcome())
  const welcomedAt = new Date().toISOString()
  const agentMap = () => agentDirectory().directory
  const welcome = createMemo(() => {
    const lead = agent()
    if (!lead?.isWorkspaceLead) return undefined
    return {
      artifactIds: [],
      bodyText: welcomeText,
      channelId: NEW_CONVERSATION_DRAFT,
      createdAt: welcomedAt,
      deleted: false,
      id: 'octy-welcome',
      mentions: [],
      sender: { kind: 'agent' as const, agentId: lead.id },
      sequence: 0,
      updatedAt: welcomedAt,
      version: 1,
      workspaceId: props.workspaceId,
    }
  })

  return (
    <div
      class="flex min-h-full flex-col items-center justify-center gap-3.5 px-4 py-10 sm:px-10 sm:pb-20"
      data-new-conversation=""
    >
      <Show
        when={welcome()}
        fallback={
          <Heading as="h1" size="title">
            What should we work on?
          </Heading>
        }
      >
        {(message) => (
          <>
            <h1 class="visually-hidden">What should we work on?</h1>
            <div class="w-full max-w-180" data-octy-welcome="">
              <MessageRow agents={agentMap()} artifacts={EMPTY_ARTIFACTS} message={message()} />
            </div>
          </>
        )}
      </Show>
      <div
        class="flex w-full max-w-180 flex-col gap-3"
        ref={(element) => {
          queueMicrotask(() => {
            textarea = element.querySelector('textarea') ?? undefined
            focusedAtOpen = document.activeElement
            textarea?.focus()
          })
        }}
      >
        <MessageComposer
          agents={agentDirectory().agents}
          artifacts={props.artifacts}
          artifactPager={artifactPager}
          channelId={NEW_CONVERSATION_DRAFT}
          disabled={!agent()}
          draft={props.draft}
          onDraftChange={props.onDraftChange}
          placeholder={`Message ${name()}…`}
          submissionContext={submissionContext()}
          voice={props.voice}
          onSubmit={async (submission) => {
            const chosen = agent()
            if (!chosen) return { clearDraft: false }
            const projectId = project()?.id
            const groupAgentIds = grouped() ? [chosen.id, ...also().map(({ id }) => id)] : undefined
            const groupUserIds = alsoPeople().map(({ id }) => id)
            const model = leadModel()
            await start({
              agentId: chosen.id,
              ...(model ? { leadModel: model } : {}),
              ...(groupAgentIds ? { groupAgentIds } : {}),
              ...(groupUserIds.length ? { groupUserIds } : {}),
              ...(projectId ? { projectId } : {}),
              requestedChoices: requestedChoices(),
              // A new group's opening message addresses every Agent in it.
              submission: groupAgentIds
                ? groupStartSubmission(submission, groupAgentIds)
                : submission,
            })
            return { clearDraft: true }
          }}
          controls={
            <>
              <ComposerPill
                label="Talking to"
                title="Who you’re talking to"
                icon={
                  <Show when={agent()?.external} fallback={<Bot aria-hidden="true" />}>
                    <AgentAvatarMark src={agentAvatarSrc(agent())} class="size-4 shrink-0" />
                  </Show>
                }
                value={agent() ? name() : 'No Agent'}
              >
                <CachedMenuSearch items={talkingToItems()} text={talkSearchText}>
                  {(shown) => (
                    <TalkingToMenuContents
                      shown={shown}
                      choices={choices}
                      groupChoices={groupChoices}
                      people={people}
                      agentId={() => agent()?.id}
                      defaultAgentId={defaultAgentId}
                      alsoIds={alsoIdSet}
                      onChoose={(id) => setChosenAgentId(id)}
                      onToggle={toggleAlso}
                    />
                  )}
                </CachedMenuSearch>
              </ComposerPill>
              <Show when={isLead()}>
                <WorkspaceMachinePicker workspaceId={props.workspaceId} />
                <ModelSelector
                  label="Lead model"
                  modelIcon={({ provider }) =>
                    // The setup line is a reason, not a model.
                    provider === 'Setup'
                      ? undefined
                      : providerIcon(provider, providerIds().get(provider))
                  }
                  models={modelOptions()}
                  value={leadChoice()}
                  footer={setupFooter()}
                  onChange={(id) => setLeadChoice(id)}
                />
                <ComposerEffortPill
                  options={effortChoices()}
                  value={effort()}
                  onChange={(level) =>
                    setChosenEffort(
                      effectiveModel()?.thinkingLevels?.find((candidate) => candidate === level)
                    )
                  }
                />
              </Show>
              <Show when={projectChoices().length}>
                <ComposerPill
                  label="Project"
                  title="Project"
                  icon={<Folder aria-hidden="true" />}
                  value={project()?.name ?? 'No project'}
                >
                  <CachedMenuSearch items={projectMenuItems()} text={projectMenuSearchText}>
                    {(shown) => (
                      <DropdownMenuGroup>
                        <DropdownMenuLabel>Start in a project</DropdownMenuLabel>
                        <DropdownMenuRadioGroup
                          value={chosenProjectId()}
                          onChange={setChosenProjectId}
                        >
                          <For each={shown()} keyed={(choice) => choice.id}>
                            {(choice) => (
                              <DropdownMenuRadioItem value={choice().id}>
                                <span class="truncate">{choice().name}</span>
                              </DropdownMenuRadioItem>
                            )}
                          </For>
                        </DropdownMenuRadioGroup>
                      </DropdownMenuGroup>
                    )}
                  </CachedMenuSearch>
                </ComposerPill>
              </Show>
            </>
          }
        />
        <Show when={isLead()}>
          <ModelSetupLine setup={setup} />
        </Show>
        {/* A coworker who can't see the project would be in the group and never find it. */}
        <Show when={alsoPeople().length ? project() : undefined}>
          {(chosen) => (
            <Text variant="caption" tone="muted" role="status" data-group-project="">
              {`Only people who can see ${chosen().name} can read this group.`}
            </Text>
          )}
        </Show>
        <For each={outsideAgents()}>
          {(outside) => (
            <Text variant="caption" tone="muted" role="status" data-group-outside-agent="">
              {outsideAgentNotice(outside.name, outside.external?.sharedContext === true)}
            </Text>
          )}
        </For>
        <Show when={props.promptLinkUrl && props.draft.trim() ? props.promptLinkUrl : undefined}>
          {(webUrl) => (
            <div class="flex justify-end">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  void copyPromptLink(props.draft, webUrl()).then((outcome) =>
                    outcome.ok
                      ? toast.success('Prompt link copied', {
                          description: 'Opening it shows the prompt as a draft. Nothing is sent.',
                        })
                      : toast.error(outcome.message)
                  )
                }
              >
                <Link aria-hidden="true" />
                Copy prompt link
              </Button>
            </div>
          )}
        </Show>
        <PromptSuggestions
          suggestions={NEW_CONVERSATION_SUGGESTIONS}
          draft={props.draft}
          onSelect={(text) => {
            props.onDraftChange(text)
            queueMicrotask(() => textarea?.focus())
          }}
        />
      </div>
    </div>
  )
}
