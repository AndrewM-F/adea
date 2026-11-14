import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { settledData } from '@adea-ai/data'
import { useModelConnectionsQuery } from '@adea-ai/data/model-connections'
import type { AgentSummary, ArtifactSummary, ProjectSummary } from '@adea-ai/types'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import { Suggestion, Suggestions } from '@adea-ai/ui/components/composites/suggestion'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { ChevronDown } from 'lucide-solid'
import { createMemo, createSignal, For, Show, type JSX } from 'solid-js'

import { readCostLatencyPreference } from './cost-latency-preference'
import type { LeadRequestedChoices } from './lead-model-request'
import { rankSelectableModels } from './lead-model-ranking'
import { projectSelectableModels } from './lead-model-state'
import { MessageComposer, type ComposerSubmission } from './message-composer'
import {
  modelChoiceId,
  NEW_CONVERSATION_DRAFT,
  NEW_CONVERSATION_SUGGESTIONS,
  newConversationAgents,
  payerLabel,
} from './new-conversation-model'
import type { TranscriptionProvider } from './platform'

const DEFAULT_MODEL = 'workspace-default'

export type NewConversationStart = Readonly<{
  agentId: string
  requestedChoices: LeadRequestedChoices
  submission: ComposerSubmission
}>

/** One bottom-bar pill: a ghost trigger that opens a short menu above the composer. */
function ComposerPill(props: {
  children: JSX.Element
  label: string
  title: string
  value: string
}) {
  return (
    <DropdownMenu placement="top-start" gutter={6}>
      <DropdownMenuTrigger
        as={Button}
        variant="ghost"
        size="sm"
        title={props.title}
        aria-label={`${props.label}: ${props.value}`}
        data-new-conversation-pill={props.label}
      >
        <span class="max-w-40 truncate">{props.value}</span>
        <ChevronDown aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent hideArrow class="w-72 max-w-full">
        {props.children}
      </DropdownMenuContent>
    </DropdownMenu>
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
  onDraftChange: (value: string) => void
  onStart: (start: NewConversationStart) => Promise<void>
  projects: readonly ProjectSummary[]
  transcription?: TranscriptionProvider
  workspaceId: string
}) {
  const choices = createMemo(() => newConversationAgents(props.agents))
  const [chosenAgentId, setChosenAgentId] = createSignal<string>()
  const agent = createMemo(() => choices().find(({ id }) => id === chosenAgentId()) ?? choices()[0])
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
  const modelOptions = createMemo<ModelOption[]>(() => [
    {
      id: DEFAULT_MODEL,
      label: 'Workspace default',
      provider: 'Automatic',
      description: 'The workspace’s lead model setup decides.',
    },
    ...models().map((model) => ({
      id: modelChoiceId(model.choice),
      label: model.choice.providerModel,
      provider: model.provider,
      description: model.accountRef,
    })),
  ])
  const chosenModel = createMemo(() =>
    models().find((model) => modelChoiceId(model.choice) === leadChoice())
  )
  const requestedChoices = (): LeadRequestedChoices => {
    const model = isLead() ? chosenModel() : undefined
    return model ? { lead: model.choice } : {}
  }
  let textarea: HTMLTextAreaElement | undefined

  const name = () => agent()?.name ?? 'an Agent'

  return (
    <div
      class="flex min-h-full flex-col items-center justify-center gap-3.5 px-4 py-10 sm:px-10 sm:pb-20"
      data-new-conversation=""
    >
      <Show when={isLead()}>
        <img class="size-21 object-contain" src={OCTY_FACE_SRC} alt="" />
      </Show>
      <Heading as="h1" size="title">
        What should we work on?
      </Heading>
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
          channelId={NEW_CONVERSATION_DRAFT}
          disabled={!agent()}
          draft={props.draft}
          onDraftChange={props.onDraftChange}
          placeholder={`Message ${name()}…`}
          submissionContext={`${agent()?.id ?? ''}|${leadChoice()}`}
          transcription={props.transcription}
          onSubmit={async (submission) => {
            const chosen = agent()
            if (!chosen) return { clearDraft: false }
            await props.onStart({
              agentId: chosen.id,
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
                value={agent()?.name ?? 'No Agent'}
              >
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Who you’re talking to</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={agent()?.id ?? ''}
                    onChange={(id: string) => setChosenAgentId(id)}
                  >
                    <For each={choices()}>
                      {(choice) => (
                        <DropdownMenuRadioItem value={choice.id}>
                          <span class="flex min-w-0 flex-col">
                            <span class="truncate">{choice.name}</span>
                            <Show when={choice.isWorkspaceLead || choice.roleSummary}>
                              <span class="text-muted-foreground truncate text-xs">
                                {choice.isWorkspaceLead ? 'Workspace lead' : choice.roleSummary}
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
                <ModelSelector
                  label="Lead model"
                  models={modelOptions()}
                  value={leadChoice()}
                  onChange={setLeadChoice}
                />
              </Show>
              <ComposerPill label="Project" title="Project" value="No project">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>New conversations start outside a project</DropdownMenuLabel>
                  <DropdownMenuRadioGroup value="">
                    <DropdownMenuRadioItem value="">No project</DropdownMenuRadioItem>
                    <For each={props.projects}>
                      {(project) => (
                        <DropdownMenuRadioItem value={project.id} disabled>
                          {project.name}
                        </DropdownMenuRadioItem>
                      )}
                    </For>
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </ComposerPill>
              <Show when={isLead()}>
                <ComposerPill
                  label="Who pays"
                  title="Who pays"
                  value={payerLabel(chosenModel()?.fundingSource)}
                >
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Who pays</DropdownMenuLabel>
                    <DropdownMenuRadioGroup value="current">
                      <DropdownMenuRadioItem value="current" disabled>
                        <span class="flex min-w-0 flex-col">
                          <span>{payerLabel(chosenModel()?.fundingSource)}</span>
                          <span class="text-muted-foreground text-xs">
                            Follows the lead model. You review the payer before a turn runs.
                          </span>
                        </span>
                      </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                </ComposerPill>
              </Show>
            </>
          }
        />
        <Suggestions
          class="justify-center"
          label="Suggested prompts"
          onSelect={(text) => {
            props.onDraftChange(text)
            queueMicrotask(() => textarea?.focus())
          }}
        >
          <For each={NEW_CONVERSATION_SUGGESTIONS}>{(text) => <Suggestion text={text} />}</For>
        </Suggestions>
      </div>
    </div>
  )
}
