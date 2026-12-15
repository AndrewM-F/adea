/*
 * Switch agent or model, and Fork from turn (adea#399). Loaded on first use. The person picks the
 * target, reviews exactly what the target will be told (or that it reopens its own conversation),
 * confirms stopping an agent that is still working, and only then does anything change.
 */
import type { HarnessRun, RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { Alert, AlertDescription, AlertTitle } from '@adea-ai/ui/components/ui/alert'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { CodeBlock } from '@adea-ai/ui/components/ui/code-block'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@adea-ai/ui/components/ui/collapsible'
import { Label } from '@adea-ai/ui/components/ui/label'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createMemo, createSignal, createUniqueId, For, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import type { DevRuntimeService } from '../platform'
import {
  executeAgentSwitch,
  planAgentSwitch,
  sessionRun,
  type AgentChoices,
  type AgentSwitchRequest,
} from './model/agent-switch'
import type { ChatConversationModel } from './model/index'
import { sessionLineageStore, type SessionLineageStore } from './model/session-lineage'
import { buildChatTurns } from './model/turns'
import type { ChatConversation } from './model/types'
import { projectTranscriptEvents } from './presentation'

export type AgentSwitchDialogProps = Readonly<{
  mode: 'switch' | 'fork'
  /** Fork: the prompt event id of the last turn carried over. */
  forkTurnId?: string
  conversation: ChatConversation
  /** The transcript window the chat holds. */
  events: readonly RuntimeEvent[]
  historyComplete: boolean
  model: Pick<ChatConversationModel, 'create' | 'relaunch' | 'cancel' | 'runs' | 'attach'>
  runtime: DevRuntimeService
  choices: () => Promise<AgentChoices>
  journal?: SessionLineageStore
  /** The switch or fork happened: the host shows the conversation the agent now runs in. */
  onDone: (conversation: ChatConversation) => void
  onClose: () => void
}>

const HARNESS_DEFAULT = ''

const kilobytes = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`

export function AgentSwitchDialog(props: AgentSwitchDialogProps): JSX.Element {
  const journal = untrack(() => props.journal) ?? sessionLineageStore()
  const ids = {
    agent: createUniqueId(),
    model: createUniqueId(),
    worktree: createUniqueId(),
    prompt: createUniqueId(),
  }
  const [choices, setChoices] = createSignal<AgentChoices>()
  const [sourceRun, setSourceRun] = createSignal<HarnessRun | undefined>()
  const [loadError, setLoadError] = createSignal<string>()
  const [installationId, setInstallationId] = createSignal('')
  const [modelId, setModelId] = createSignal(HARNESS_DEFAULT)
  const [worktree, setWorktree] = createSignal<'same' | 'new'>(
    untrack(() => props.mode) === 'fork' ? 'new' : 'same'
  )
  const [newPrompt, setNewPrompt] = createSignal('')
  const [confirmStop, setConfirmStop] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  // One key per reviewed transition: a retry of the same review reuses it, so the host replays what
  // the first attempt made; any change to the review starts a new one.
  const [key, setKey] = createSignal(crypto.randomUUID())
  const changed = () => {
    setKey(crypto.randomUUID())
    setError(undefined)
  }

  void Promise.all([
    untrack(() => props.choices()),
    untrack(() => props.model.runs(props.conversation.runtimeSessionId)),
  ]).then(
    ([loaded, runs]) => {
      setChoices(loaded)
      const latest = sessionRun(runs)
      setSourceRun(latest)
      // Switch starts from another harness than the current one; fork from the current one.
      const preferred =
        untrack(() => props.mode) === 'fork'
          ? loaded.harnesses.find((entry) => entry.installationId === latest?.installationId)
          : (loaded.harnesses.find((entry) => entry.installationId !== latest?.installationId) ??
            loaded.harnesses[0])
      const first = preferred ?? loaded.harnesses[0]
      if (first) setInstallationId(first.installationId)
      if (first && first.installationId === latest?.installationId && latest.modelId)
        setModelId(latest.modelId)
    },
    (failure: unknown) =>
      setLoadError(
        failure instanceof Error ? failure.message : 'The agents on this machine could not be read.'
      )
  )

  const turns = createMemo(() => buildChatTurns(projectTranscriptEvents(props.events)).turns)
  const harness = () =>
    choices()?.harnesses.find((entry) => entry.installationId === installationId())
  const request = createMemo((): AgentSwitchRequest | undefined => {
    if (!choices() || installationId() === '') return undefined
    return {
      mode: props.mode,
      source: props.conversation,
      ...(sourceRun() ? { sourceRun: sourceRun()! } : {}),
      target: {
        installationId: installationId(),
        ...(modelId() !== HARNESS_DEFAULT ? { modelId: modelId() } : {}),
      },
      worktree: worktree(),
      ...(props.forkTurnId !== undefined ? { forkTurnId: props.forkTurnId } : {}),
      newPrompt: newPrompt(),
      turns: turns(),
      historyComplete: props.historyComplete,
    }
  })
  const plan = createMemo(() => {
    const current = request()
    const loaded = choices()
    return current && loaded ? planAgentSwitch(current, loaded) : undefined
  })
  const forkTurnNumber = () =>
    props.forkTurnId === undefined
      ? undefined
      : turns().findIndex(
          (turn) => turn.id === props.forkTurnId || turn.user?.id === props.forkTurnId
        ) + 1
  const ready = () => {
    const current = plan()
    return (
      current !== undefined &&
      current.kind !== 'refused' &&
      (!current.needsStop || confirmStop()) &&
      !busy()
    )
  }

  const submit = async () => {
    const current = plan()
    const reviewed = request()
    const loaded = choices()
    if (!current || !reviewed || !loaded || !ready()) return
    setBusy(true)
    setError(undefined)
    try {
      const result = await executeAgentSwitch(
        { model: props.model, runtime: props.runtime, journal, choices: loaded },
        reviewed,
        current,
        { key: key(), confirmStop: confirmStop() }
      )
      props.onDone(result.conversation)
      props.onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The switch failed.')
    } finally {
      setBusy(false)
    }
  }

  const title = () =>
    props.mode === 'fork'
      ? `Fork from turn ${forkTurnNumber() || ''}`.trim()
      : 'Switch agent or model'
  const description = () =>
    props.mode === 'fork'
      ? 'Start a new session with this conversation up to the chosen turn. The original conversation is not changed.'
      : 'Continue this work with another agent or model on this machine. The original session and its worktree are kept.'

  return (
    <ModalDialog
      open
      size="fit"
      onClose={props.onClose}
      title={title()}
      description={description()}
      data-agent-switch-dialog={props.mode}
      footer={
        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={props.onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!ready()}
            data-agent-switch-confirm=""
            onClick={() => void submit()}
          >
            <Show when={busy()}>
              <Spinner size="inline" label={false} />
            </Show>
            {error() ? 'Try again' : props.mode === 'fork' ? 'Fork' : 'Switch'}
          </Button>
        </div>
      }
    >
      <div class="flex flex-col gap-4">
        <Show when={loadError()}>
          {(message) => (
            <Alert variant="destructive">
              <AlertDescription>{message()}</AlertDescription>
            </Alert>
          )}
        </Show>
        <Show
          when={choices()}
          fallback={
            <Show when={!loadError()}>
              <Spinner label="Reading the agents on this machine" />
            </Show>
          }
        >
          {(loaded) => (
            <>
              <div class="grid grid-cols-2 gap-3">
                <div class="flex flex-col gap-2">
                  <Label for={ids.agent}>Agent</Label>
                  <NativeSelect
                    id={ids.agent}
                    value={installationId()}
                    data-agent-switch-harness=""
                    options={loaded().harnesses.map((entry) => ({
                      value: entry.installationId,
                      label:
                        entry.installationId === sourceRun()?.installationId
                          ? `${entry.name} (current)`
                          : entry.name,
                    }))}
                    onChange={(event) => {
                      setInstallationId(event.currentTarget.value)
                      setModelId(HARNESS_DEFAULT)
                      changed()
                    }}
                  />
                </div>
                <div class="flex flex-col gap-2">
                  <Label for={ids.model}>Model</Label>
                  <NativeSelect
                    id={ids.model}
                    value={modelId()}
                    data-agent-switch-model=""
                    options={[
                      { value: HARNESS_DEFAULT, label: 'Harness default' },
                      ...(harness()?.models ?? []).map((entry) => ({
                        value: entry.id,
                        label: entry.displayName,
                      })),
                    ]}
                    onChange={(event) => {
                      setModelId(event.currentTarget.value)
                      changed()
                    }}
                  />
                </div>
              </div>
              <div class="flex flex-col gap-2">
                <Label for={ids.worktree}>Where it works</Label>
                <NativeSelect
                  id={ids.worktree}
                  value={worktree()}
                  data-agent-switch-worktree=""
                  options={[
                    { value: 'same', label: 'This worktree' },
                    { value: 'new', label: 'A new worktree at this worktree’s commit' },
                  ]}
                  onChange={(event) => {
                    setWorktree(event.currentTarget.value === 'new' ? 'new' : 'same')
                    changed()
                  }}
                />
              </div>
              <div class="flex flex-col gap-2">
                <Label for={ids.prompt}>Next message (optional)</Label>
                <Textarea
                  id={ids.prompt}
                  rows={3}
                  value={newPrompt()}
                  placeholder="Sent exactly as written, after the handoff."
                  data-agent-switch-prompt=""
                  onInput={(event) => {
                    setNewPrompt(event.currentTarget.value)
                    changed()
                  }}
                />
              </div>
              <Show when={plan()}>{(current) => <SwitchPreview plan={current()} />}</Show>
              <Show
                when={(() => {
                  const current = plan()
                  return current && current.kind !== 'refused' && current.needsStop
                })()}
              >
                <Checkbox
                  checked={confirmStop()}
                  onChange={(checked: boolean) => {
                    setConfirmStop(checked)
                    changed()
                  }}
                  label="Stop the agent that is working in this session first"
                  data-agent-switch-stop=""
                />
              </Show>
            </>
          )}
        </Show>
        <Show when={error()}>
          {(message) => (
            <Alert variant="destructive" data-agent-switch-error="">
              <AlertTitle>Nothing was lost</AlertTitle>
              <AlertDescription>
                {message()} Try again to finish the same switch without starting a second one.
              </AlertDescription>
            </Alert>
          )}
        </Show>
      </div>
    </ModalDialog>
  )
}

function SwitchPreview(props: { plan: ReturnType<typeof planAgentSwitch> }): JSX.Element {
  return (
    <section
      class="flex flex-col gap-2"
      aria-label="What the agent gets"
      data-agent-switch-preview=""
    >
      <Show when={props.plan.kind === 'refused' ? props.plan : undefined}>
        {(refused) => (
          <Alert variant="destructive" data-agent-switch-refused={refused().reason}>
            <AlertDescription>{refused().message}</AlertDescription>
          </Alert>
        )}
      </Show>
      <Show when={props.plan.kind === 'native_resume' ? props.plan : undefined}>
        <div class="flex flex-col gap-1">
          <div class="flex items-center gap-2">
            <Badge variant="success" data-agent-switch-continuity="native_resume">
              Same conversation
            </Badge>
            <Text variant="label">
              The harness reopens its own conversation with the new model.
            </Text>
          </div>
          <Text variant="caption" tone="muted">
            Nothing is summarized. History stays in this session.
          </Text>
        </div>
      </Show>
      <Show when={props.plan.kind === 'portable_handoff' ? props.plan : undefined}>
        {(portable) => (
          <div class="flex flex-col gap-2">
            <div class="flex items-center gap-2">
              <Badge variant="info" data-agent-switch-continuity="portable_handoff">
                Context handoff
              </Badge>
              <Text variant="label">
                {`${portable().handoff.includedTurns} of ${portable().handoff.consideredTurns} turns · ${kilobytes(portable().handoff.bytes)}`}
              </Text>
            </div>
            <Text variant="caption" tone="muted">
              {portable().whyPortable}
            </Text>
            <Show when={portable().handoff.omitted.length > 0}>
              <ul class="flex list-disc flex-col gap-1 ps-5" aria-label="Not included">
                <For each={portable().handoff.omitted}>
                  {(entry) => (
                    <li>
                      <Text variant="caption" tone="muted">
                        {entry.label}
                      </Text>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Collapsible>
              <CollapsibleTrigger
                render={(part) => <Button {...part} variant="ghost" size="sm" class="self-start" />}
              >
                Show the exact handoff
              </CollapsibleTrigger>
              <CollapsibleContent>
                <CodeBlock code={portable().handoff.prompt} language="markdown" size="sm" wrap />
              </CollapsibleContent>
            </Collapsible>
          </div>
        )}
      </Show>
    </section>
  )
}
