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
import { MenuSearch } from '@adea-ai/ui/components/ui/menu-search'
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
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { AgentAvatarMark, agentAvatarSrc } from './agent-avatars'
import { readCostLatencyPreference } from './cost-latency-preference'
import {
  audienceChoices,
  canManageGroup,
  describeHumans,
  outsideAgentNotice,
} from './group-audience-model'
import { HarnessMark } from './harness-mark'
import type { LeadRequestedChoices } from './lead-model-request'
import { octyDefaultPayer } from './octy-payer'
import { rankSelectableModels } from './lead-model-ranking'
import { accountLabel } from './lead-payer'
import {
  leadEffortLevel,
  pickedModel,
  projectRoleModel,
  projectSelectableModels,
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
  newConversationAgents,
  newConversationGroupAgents,
  newConversationProjects,
  nextOctyWelcome,
} from './new-conversation-model'
import type { VoiceClient } from '@adea-ai/app-framework/voice'

const DEFAULT_MODEL = 'workspace-default'
const NO_PROJECT = ''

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
  const choices = createMemo(() => newConversationAgents(props.agents))
  const isDefault = (choice: AgentSummary) => choice.id === choices()[0]?.id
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
    const found = choices().find(({ id }) => id === asked)
    if (found) talkedTo.add(found.id)
    return found ?? (asked && talkedTo.has(asked) ? undefined : choices()[0])
  })
  // This machine's own workspace can start a group: several of its Agents in one conversation. In a
  // signed-in workspace its owners and admins can, with coworkers too, as in Add people or agents.
  const keptHere = () => props.client.hasLocalAgent(props.workspaceId)
  const membersQuery = useWorkspaceMembersQuery(props.client, () =>
    keptHere() ? undefined : props.workspaceId
  )
  const members = () => settledData(membersQuery)?.members ?? []
  const startsGroups = () => keptHere() || canManageGroup(members(), props.currentUserId)
  const groupChoices = createMemo(() => {
    const first = agent()
    const able = newConversationGroupAgents(choices(), props.currentUserId)
    // A conversation with an outside agent that cannot be in a group stays with it alone.
    return startsGroups() && first && able.includes(first)
      ? able.filter(({ id }) => id !== first.id)
      : []
  })
  const people = createMemo(() => {
    const first = agent()
    if (keptHere() || !startsGroups() || !first) return []
    if (!newConversationGroupAgents([first], props.currentUserId).length) return []
    const { humans } = audienceChoices({
      agents: [],
      excludeUserId: props.currentUserId,
      members: members(),
      workspaces: [],
    })
    return describeHumans(humans).map(({ choice, detail, label }) => ({
      id: choice.userId,
      name: label,
      roleSummary: detail,
    }))
  })
  const [alsoIds, setAlsoIds] = createSignal<readonly string[]>([])
  const also = createMemo(() => groupChoices().filter(({ id }) => alsoIds().includes(id)))
  const alsoPeople = createMemo(() => people().filter(({ id }) => alsoIds().includes(id)))
  const toggleAlso = (id: string, checked: boolean) =>
    setAlsoIds((current) => [...current.filter((other) => other !== id), ...(checked ? [id] : [])])
  const grouped = () => also().length > 0 || alsoPeople().length > 0
  // What an outside agent's provider gets from a group, said before the group exists.
  const outsideAgents = () =>
    !keptHere() && grouped() && agent()
      ? [agent()!, ...also()].filter(({ external }) => external)
      : []
  const isLead = () => agent()?.isWorkspaceLead === true && !grouped()
  const [leadPick, setLeadPick] = createSignal<ApiModelChoice>()
  // Model choices exist only for the lead; another Agent runs on its own profile.
  const inventory = useModelConnectionsQuery(props.client, () => props.workspaceId, isLead)
  const models = createMemo(() =>
    rankSelectableModels(projectSelectableModels(keptData(inventory)), readCostLatencyPreference())
  )
  // Why the lead has no model (Pi Roam isn't running, no provider yet), with its one-click fix.
  const setup = useModelSetup(props.client, () => props.workspaceId)
  const setupFooter = () => {
    const action = isLead() ? setup.block()?.action : undefined
    return action ? { label: action.label, onSelect: () => void setup.run(action.kind) } : undefined
  }
  /** Provider names back to ids, for the marks. */
  const providerIds = createMemo(
    () => new Map(models().map((model) => [providerName(model.provider), model.provider]))
  )
  const modelOptions = createMemo<ModelOption[]>(() => [
    {
      id: DEFAULT_MODEL,
      label: 'Default',
      provider: 'Automatic',
      description: 'The workspace’s lead model setup decides.',
    },
    ...models().map((model) => ({
      id: modelChoiceId(model.choice),
      label: modelDisplayName(model.choice.providerModel),
      provider: providerName(model.provider),
      description: accountLabel(model),
    })),
    ...(setup.block()
      ? [
          {
            id: `setup:${setup.block()!.kind}`,
            label: setup.block()!.text,
            provider: 'Setup',
            // The label is the reason: naming it again would show it twice in the row.
            disabledReason: '',
          },
        ]
      : []),
  ])
  // The pick on the connection that serves it now (its provider's key may have been replaced).
  const chosenModel = createMemo(() => {
    const pick = leadPick()
    return pick ? (pickedModel(keptData(inventory), pick) ?? undefined) : undefined
  })
  /** What the pill names is what is sent: a pick that is gone reads as Default again. */
  const leadChoice = () => {
    const model = chosenModel()
    return model ? modelChoiceId(model.choice) : DEFAULT_MODEL
  }
  const setLeadChoice = (id: string) =>
    setLeadPick(models().find((model) => modelChoiceId(model.choice) === id)?.choice)
  // Reasoning: always a real level, pre-selected from the workspace default's level or Pi's own.
  const defaults = useWorkspaceModelDefaultsQuery(props.client, () => props.workspaceId)
  const workspaceDefaults = () => {
    const page = keptData(defaults)
    return page?.availability === 'available' ? page.defaults : undefined
  }
  const effectiveModel = () =>
    chosenModel() ?? projectRoleModel(keptData(inventory), workspaceDefaults(), 'lead')
  // No default the lead can run on (none saved yet, or it is not ready): start on the first ready
  // model rather than "Default", which would send a turn refused with "Nothing ran".
  createEffect(
    () =>
      isLead() &&
      leadChoice() === DEFAULT_MODEL &&
      keptData(inventory) &&
      !defaults.isFetching &&
      keptData(defaults)?.availability === 'available' &&
      !projectRoleModel(keptData(inventory), workspaceDefaults(), 'lead') &&
      models().length > 0
        ? modelChoiceId(models()[0]!.choice)
        : undefined,
    (first) => {
      if (first && leadChoice() === DEFAULT_MODEL) setLeadChoice(first)
    }
  )
  const [chosenEffort, setChosenEffort] = createSignal<ApiModelThinkingLevel>()
  const effort = () =>
    leadEffortLevel(
      effectiveModel()?.thinkingLevels,
      chosenEffort(),
      chosenModel() ? undefined : workspaceDefaults()?.lead?.thinkingLevel
    )
  const effortChoices = () =>
    (effectiveModel()?.thinkingLevels ?? []).map((id) => ({
      id,
      label: id === 'xhigh' ? 'Extra high' : id[0]!.toUpperCase() + id.slice(1),
    }))
  // Who pays: the machine's default from Settings › Machines › Octy, sent with the first message
  // and enforced by Adea at prepare.
  const payer = () => (isLead() ? octyDefaultPayer(props.workspaceId) : undefined)
  // Where it starts: one of the workspace's active projects, or none. This machine's own
  // workspaces keep their topics outside projects.
  const projectChoices = createMemo(() =>
    props.client.hasLocalAgent(props.workspaceId) ? [] : newConversationProjects(props.projects)
  )
  const [chosenProjectId, setChosenProjectId] = createSignal<string>(NO_PROJECT)
  const project = () => projectChoices().find(({ id }) => id === chosenProjectId())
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
    const listed = newConversationAgents(props.agents)
    const gone = asked.find(({ id }) => !listed.some((entry) => entry.id === id))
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
    const asked = props.agents.filter(({ id }) => ids.includes(id))
    const refresh = props.refreshAgents
    return props
      .onStart(input, () => left)
      .catch(async (cause: unknown) => {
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

  const name = () =>
    agent()
      ? [agent()!, ...also(), ...alsoPeople()].map((entry) => entry.name).join(', ')
      : 'an Agent'
  // Octy greets each new conversation, as its own message. Drawn here only: it is not stored and
  // never sent to the model.
  const welcomeText = untrack(() => nextOctyWelcome())
  const welcomedAt = new Date().toISOString()
  const agentMap = createMemo(() => new Map(props.agents.map((entry) => [entry.id, entry])))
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
              <MessageRow agents={agentMap()} artifacts={new Map()} message={message()} />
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
          agents={props.agents}
          artifacts={props.artifacts}
          artifactPager={artifactPager}
          channelId={NEW_CONVERSATION_DRAFT}
          disabled={!agent()}
          draft={props.draft}
          onDraftChange={props.onDraftChange}
          placeholder={`Message ${name()}…`}
          submissionContext={`${agent()?.id ?? ''}|${[...also(), ...alsoPeople()]
            .map(({ id }) => id)
            .join(
              ','
            )}|${leadChoice()}|${chosenEffort() ?? ''}|${payer() ?? ''}|${project()?.id ?? ''}`}
          voice={props.voice}
          onSubmit={async (submission) => {
            const chosen = agent()
            if (!chosen) return { clearDraft: false }
            const projectId = grouped() ? undefined : project()?.id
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
                <MenuSearch
                  items={[...choices(), ...people()]}
                  text={(choice) => `${choice.name} ${choice.roleSummary ?? ''}`}
                >
                  {(shown) => (
                    <>
                      <DropdownMenuGroup>
                        <DropdownMenuLabel>Who you’re talking to</DropdownMenuLabel>
                        <DropdownMenuRadioGroup
                          value={agent()?.id ?? ''}
                          onChange={(id: string) => setChosenAgentId(id)}
                        >
                          <For
                            each={choices().filter((choice) => shown().includes(choice))}
                            keyed={(choice) => choice.id}
                          >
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
                      <Show when={groupChoices().some((choice) => shown().includes(choice))}>
                        <DropdownMenuSeparator />
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>Also in this conversation</DropdownMenuLabel>
                          <For
                            each={groupChoices().filter((choice) => shown().includes(choice))}
                            keyed={(choice) => choice.id}
                          >
                            {(choice) => (
                              <DropdownMenuCheckboxItem
                                checked={alsoIds().includes(choice().id)}
                                closeOnSelect={false}
                                onChange={(checked) => toggleAlso(choice().id, checked)}
                              >
                                <span class="truncate">{choice().name}</span>
                              </DropdownMenuCheckboxItem>
                            )}
                          </For>
                        </DropdownMenuGroup>
                      </Show>
                      <Show when={people().some((person) => shown().includes(person))}>
                        <DropdownMenuSeparator />
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>With coworkers</DropdownMenuLabel>
                          <For
                            each={people().filter((person) => shown().includes(person))}
                            keyed={(person) => person.id}
                          >
                            {(person) => (
                              <DropdownMenuCheckboxItem
                                checked={alsoIds().includes(person().id)}
                                closeOnSelect={false}
                                onChange={(checked) => toggleAlso(person().id, checked)}
                              >
                                <span class="truncate">{person().name}</span>
                              </DropdownMenuCheckboxItem>
                            )}
                          </For>
                        </DropdownMenuGroup>
                      </Show>
                    </>
                  )}
                </MenuSearch>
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
              {/* A group starts outside any project. */}
              <Show when={projectChoices().length && !grouped()}>
                <ComposerPill
                  label="Project"
                  title="Project"
                  icon={<Folder aria-hidden="true" />}
                  value={project()?.name ?? 'No project'}
                >
                  <MenuSearch
                    items={[{ id: NO_PROJECT, name: 'No project' }, ...projectChoices()]}
                    text={(choice) => choice.name}
                  >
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
                  </MenuSearch>
                </ComposerPill>
              </Show>
            </>
          }
        />
        <Show when={isLead()}>
          <ModelSetupLine setup={setup} />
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
