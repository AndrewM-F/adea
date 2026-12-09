import type { AgentHqApiClient } from '@adea-ai/api-client'
import { settledData, useArtifactOlderPages } from '@adea-ai/data'
import {
  useModelConnectionsQuery,
  useWorkspaceModelDefaultsQuery,
} from '@adea-ai/data/model-connections'
import type { ApiModelThinkingLevel } from '@adea-ai/api-client/model-connections'
import type { AgentSummary, ArtifactSummary, ProjectSummary } from '@adea-ai/types'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import {
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { providerName } from '@adea-ai/types/model-providers'
import { ComposerEffortPill, ComposerMenuPill } from '@adea-ai/dev-view/chat/composer-controls'
import { Bot, CreditCard, Folder } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { readCostLatencyPreference } from './cost-latency-preference'
import { HarnessMark } from './harness-mark'
import type { LeadRequestedChoices } from './lead-model-request'
import { payerConflict, payerLabel, payerOptions } from './lead-payer'
import { rankSelectableModels } from './lead-model-ranking'
import { leadEffortLevel, projectRoleModel, projectSelectableModels } from './lead-model-state'
import { WorkspaceMachinePicker } from './machine-picker'
import { MessageComposer, type ComposerSubmission } from './message-composer'
import { MessageRow } from './message-row'
import { ModelSetupLine, useModelSetup } from './model-setup'
import { PromptSuggestions } from './prompt-templates-ui'
import { ProviderMark } from './provider-mark'
import {
  modelChoiceId,
  NEW_CONVERSATION_DRAFT,
  NEW_CONVERSATION_SUGGESTIONS,
  newConversationAgents,
  newConversationProjects,
  nextOctyWelcome,
} from './new-conversation-model'
import type { VoiceClient } from '@adea-ai/app-framework/voice'

const DEFAULT_MODEL = 'workspace-default'
const ANY_PAYER = 'any'
const NO_PROJECT = ''

/** The lead conversation's marks: the workspace default runs on Pi Durable, so it wears Pi's. */
const providerIcon = (provider: string) =>
  provider === 'Automatic' ? (
    <HarnessMark harnessId="pi" name="Pi Durable" class="size-4" />
  ) : (
    <ProviderMark providerId={provider} name={providerName(provider)} class="size-4" />
  )

export type NewConversationStart = Readonly<{
  agentId: string
  /** The active project the conversation starts in; absent starts it outside any project. */
  projectId?: string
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
  draft: string
  /** The Agent chosen when the surface opens (an Agent card's Open chat). */
  initialAgentId?: string
  onDraftChange: (value: string) => void
  onStart: (start: NewConversationStart) => Promise<void>
  projects: readonly ProjectSummary[]
  voice?: VoiceClient
  workspaceId: string
}) {
  const artifactPager = useArtifactOlderPages(props.client, () => props.workspaceId)
  const choices = createMemo(() => newConversationAgents(props.agents))
  const [chosenAgentId, setChosenAgentId] = createSignal<string>()
  const agent = createMemo(
    () =>
      choices().find(({ id }) => id === (chosenAgentId() ?? props.initialAgentId)) ?? choices()[0]
  )
  const isLead = () => agent()?.isWorkspaceLead === true
  const [leadChoice, setLeadChoice] = createSignal<string>(DEFAULT_MODEL)
  // Model choices exist only for the lead; another Agent runs on its own profile.
  const inventory = useModelConnectionsQuery(props.client, () => props.workspaceId, isLead)
  const models = createMemo(() =>
    rankSelectableModels(
      projectSelectableModels(settledData(inventory)),
      readCostLatencyPreference()
    )
  )
  // Why the lead has no model (the Pi host is down, no provider key yet), with its one-click fix.
  const setup = useModelSetup(props.client, () => props.workspaceId)
  const setupFooter = () => {
    const action = isLead() ? setup.block()?.action : undefined
    return action ? { label: action.label, onSelect: () => void setup.run(action.kind) } : undefined
  }
  const modelOptions = createMemo<ModelOption[]>(() => [
    {
      id: DEFAULT_MODEL,
      label: 'Default',
      provider: 'Automatic',
      description: 'The workspace’s lead model setup decides.',
    },
    ...models().map((model) => ({
      id: modelChoiceId(model.choice),
      label: model.choice.providerModel,
      provider: model.provider,
      description: model.accountRef,
    })),
    ...(setup.block()
      ? [
          {
            id: `setup:${setup.block()!.kind}`,
            label: setup.block()!.text,
            provider: 'Setup',
            disabledReason: setup.block()!.text,
          },
        ]
      : []),
  ])
  const chosenModel = createMemo(() =>
    models().find((model) => modelChoiceId(model.choice) === leadChoice())
  )
  // Reasoning: always a real level, pre-selected from the workspace default's level or Pi's own.
  const defaults = useWorkspaceModelDefaultsQuery(props.client, () => props.workspaceId)
  const workspaceDefaults = () => {
    const page = settledData(defaults)
    return page?.availability === 'available' ? page.defaults : undefined
  }
  const effectiveModel = () =>
    chosenModel() ?? projectRoleModel(settledData(inventory), workspaceDefaults(), 'lead')
  // No default the lead can run on (none saved yet, or it is not ready): start on the first ready
  // model rather than "Default", which would send a turn refused with "Nothing ran".
  createEffect(
    () =>
      isLead() &&
      leadChoice() === DEFAULT_MODEL &&
      settledData(inventory) &&
      !defaults.isFetching &&
      settledData(defaults)?.availability === 'available' &&
      !projectRoleModel(settledData(inventory), workspaceDefaults(), 'lead') &&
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
  // Who pays: a funding source the machine lists with ready models, or none asked for. The pick
  // is sent with the first message and enforced by Adea at prepare; nothing here decides a payer.
  const [chosenPayer, setChosenPayer] = createSignal<string>(ANY_PAYER)
  const payers = createMemo(() => payerOptions(models()))
  const payer = () =>
    isLead() ? payers().find((option) => option.fundingSource === chosenPayer()) : undefined
  const conflict = () => payerConflict(payer()?.fundingSource, chosenModel())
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
    const fundingSource = payer()?.fundingSource
    return {
      ...(model ? { lead: level ? { ...model.choice, thinkingLevel: level } : model.choice } : {}),
      ...(fundingSource ? { payer: fundingSource } : {}),
    }
  }
  let textarea: HTMLTextAreaElement | undefined

  const name = () => agent()?.name ?? 'an Agent'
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
          submissionContext={`${agent()?.id ?? ''}|${leadChoice()}|${chosenEffort() ?? ''}|${payer()?.fundingSource ?? ''}|${project()?.id ?? ''}`}
          voice={props.voice}
          onSubmit={async (submission) => {
            const chosen = agent()
            if (!chosen) return { clearDraft: false }
            const projectId = project()?.id
            await props.onStart({
              agentId: chosen.id,
              ...(projectId ? { projectId } : {}),
              requestedChoices: requestedChoices(),
              submission,
            })
            return { clearDraft: true }
          }}
          controls={
            <>
              <ComposerPill
                label="Talking to"
                title="Who you’re talking to"
                icon={<Bot aria-hidden="true" />}
                value={agent()?.name ?? 'No Agent'}
              >
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Who you’re talking to</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={agent()?.id ?? ''}
                    onChange={(id: string) => setChosenAgentId(id)}
                  >
                    <For each={choices()} keyed={(choice) => choice.id}>
                      {(choice) => (
                        <DropdownMenuRadioItem value={choice().id}>
                          <span class="flex min-w-0 flex-col">
                            <span class="truncate">{choice().name}</span>
                            <Show when={choice().isWorkspaceLead || choice().roleSummary}>
                              <span class="text-muted-foreground truncate text-xs">
                                {choice().isWorkspaceLead ? 'Workspace lead' : choice().roleSummary}
                              </span>
                            </Show>
                          </span>
                        </DropdownMenuRadioItem>
                      )}
                    </For>
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </ComposerPill>
              <Show when={isLead()}>
                <WorkspaceMachinePicker workspaceId={props.workspaceId} />
                <ModelSelector
                  label="Lead model"
                  providerIcon={providerIcon}
                  models={modelOptions()}
                  value={leadChoice()}
                  footer={setupFooter()}
                  onChange={setLeadChoice}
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
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Start in a project</DropdownMenuLabel>
                    <DropdownMenuRadioGroup value={chosenProjectId()} onChange={setChosenProjectId}>
                      <DropdownMenuRadioItem value={NO_PROJECT}>No project</DropdownMenuRadioItem>
                      <For each={projectChoices()} keyed={(choice) => choice.id}>
                        {(choice) => (
                          <DropdownMenuRadioItem value={choice().id}>
                            <span class="truncate">{choice().name}</span>
                          </DropdownMenuRadioItem>
                        )}
                      </For>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                </ComposerPill>
              </Show>
              <Show when={isLead()}>
                <ComposerPill
                  label="Who pays"
                  title="Who pays"
                  icon={<CreditCard aria-hidden="true" />}
                  value={payerLabel(payer()?.fundingSource)}
                >
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Who pays</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={payer()?.fundingSource ?? ANY_PAYER}
                      onChange={setChosenPayer}
                    >
                      <DropdownMenuRadioItem value={ANY_PAYER}>
                        <span class="flex min-w-0 flex-col">
                          <span>{payerLabel(undefined)}</span>
                          <span class="text-muted-foreground truncate text-xs">
                            Whoever pays for the lead model
                          </span>
                        </span>
                      </DropdownMenuRadioItem>
                      <For each={payers()} keyed={(option) => option.fundingSource}>
                        {(option) => (
                          <DropdownMenuRadioItem value={option().fundingSource}>
                            <span class="flex min-w-0 flex-col">
                              <span>{option().label}</span>
                              <span class="text-muted-foreground truncate text-xs">
                                {option().detail}
                              </span>
                            </span>
                          </DropdownMenuRadioItem>
                        )}
                      </For>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                  <Show when={conflict()}>
                    {(text) => (
                      <p
                        role="status"
                        class="text-warning px-2 py-1.5 text-xs"
                        data-payer-conflict=""
                      >
                        {text()}
                      </p>
                    )}
                  </Show>
                  <p class="border-border text-muted-foreground mt-1 border-t px-2 pt-1.5 text-xs">
                    ADEA holds the turn to this payer. You review the exact payer before it runs.
                  </p>
                </ComposerPill>
              </Show>
            </>
          }
        />
        <Show when={isLead()}>
          <ModelSetupLine setup={setup} />
        </Show>
        <PromptSuggestions
          suggestions={NEW_CONVERSATION_SUGGESTIONS}
          onSelect={(text) => {
            props.onDraftChange(text)
            queueMicrotask(() => textarea?.focus())
          }}
        />
      </div>
    </div>
  )
}
