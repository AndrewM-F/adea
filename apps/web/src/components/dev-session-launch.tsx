import { createResource, createSignal, Show, type JSX } from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Label } from '@adea-ai/ui/components/ui/label'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import type { ChatConversation, ChatConversationModel } from '@adea-ai/dev-view/chat'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  launchSelectionMemory,
  rememberLaunchSelection,
} from '@adea-ai/workspace-ui/launch-selection-memory'

import {
  deviceLaunchChoice,
  readLaunchFacts,
  type LaunchFacts,
  type LaunchSelection,
} from '../lib/dev-launch-decision'

/**
 * A chat session can exist with no agent in it: the sidebar opens one on a worktree the same way
 * it does for a terminal (#245). The hosted Resolve & launch cannot start it (it needs the
 * workspace lead, and a guest has none), so the session starts here on this device, the way first
 * run does: the remembered harness and model, or the ones picked below.
 */
export function chatSessionNeedsLaunch(conversation: ChatConversation): boolean {
  return (
    conversation.activeHarnessRunId === undefined &&
    !conversation.archived &&
    (conversation.status === 'preparing' || conversation.status === 'ready')
  )
}

export function DevSessionLaunch(
  props: Readonly<{
    client: Pick<AgentHqApiClient, 'getWorkspace'>
    runtime: DevRuntimeService
    model: Pick<ChatConversationModel, 'launch'>
    conversation: ChatConversation
    workspaceId: string
    onLaunched(conversation: ChatConversation): void
    onShowTerminal(): void
  }>
): JSX.Element {
  const [selection, setSelection] = createSignal<LaunchSelection>(launchSelectionMemory().last)
  const [prompt, setPrompt] = createSignal('')
  const [launching, setLaunching] = createSignal(false)
  const [error, setError] = createSignal('')
  // The workspace's own model rule applies at launch (the model's `initialModel`); the panel only
  // needs this machine's harnesses and which profile the session runs as.
  const [facts, { refetch: rereadFacts }] = createResource(
    () => props.conversation.runtimeSessionId,
    (): Promise<LaunchFacts> =>
      readLaunchFacts({
        client: props.client,
        runtime: props.runtime,
        scope: props.conversation.scope,
        workspaceId: props.workspaceId,
        readDefaultModel: async () => ({ kind: 'harness_default' }),
      })
  )
  const installations = () => (facts.state === 'ready' ? facts().installations : [])
  const choice = () => deviceLaunchChoice(installations(), selection())
  const families = () => [...new Set(installations().map((item) => item.family))]
  const models = () => choice()?.installation.models ?? []

  const pick = (next: LaunchSelection) => {
    setSelection(next)
    setError('')
    rememberLaunchSelection(next)
  }

  const launch = async () => {
    const current = facts.state === 'ready' ? facts() : undefined
    const chosen = choice()
    const text = prompt().trim()
    if (!current || launching()) return
    if (!chosen) {
      setError('No harness on this machine can start a session. Install one in Settings › Agents.')
      return
    }
    setLaunching(true)
    setError('')
    try {
      const launched = await props.model.launch(props.conversation.runtimeSessionId, {
        agentProfileId: current.agent.profileId,
        agentProfileVersion: current.agent.profileVersion,
        harnessInstallationId: chosen.installation.id,
        // Pi and OpenCode name a model `<provider>/<model>`; the listing already spells it so,
        // which is what lets the host credit usage and show Context (#246).
        ...(chosen.modelId ? { modelId: chosen.modelId } : {}),
        ...(text ? { initialPrompt: text } : {}),
        // An ACP harness runs as its own process; any other runs in the session's terminal.
        attachTerminal: !chosen.installation.acp,
        idempotencyKey: crypto.randomUUID(),
      })
      props.onLaunched(launched)
    } catch (caught) {
      setError(
        caught instanceof Error && caught.message
          ? caught.message
          : 'The agent could not start in this session.'
      )
    } finally {
      setLaunching(false)
    }
  }

  return (
    <section
      class="mx-auto flex h-full w-full max-w-xl flex-col justify-center gap-4 p-6"
      aria-label="Start an agent"
      data-dev-session-launch=""
    >
      <div class="flex flex-col gap-1">
        <h2 class="text-base font-medium">Start an agent in this session</h2>
        <p class="text-sm text-muted-foreground">
          It runs on this device, in this session’s worktree.
        </p>
      </div>
      <Show
        when={!facts.loading}
        fallback={
          <p role="status" class="text-sm text-muted-foreground">
            Reading this machine’s harnesses…
          </p>
        }
      >
        <Show
          when={choice()}
          fallback={
            <div role="alert" class="flex flex-wrap items-center gap-2 text-sm">
              <p>
                {facts.state === 'errored'
                  ? 'This machine’s harnesses could not be read.'
                  : 'No harness on this machine can start a session. Install one in Settings › Agents.'}
              </p>
              <Button type="button" variant="outline" size="sm" onClick={() => void rereadFacts()}>
                {facts.state === 'errored' ? 'Try again' : 'Check again'}
              </Button>
            </div>
          }
        >
          {(chosen) => (
            <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-muted-foreground">
              <Label for="dev-session-launch-harness">Harness</Label>
              <NativeSelect
                size="sm"
                wrapperClass="max-w-40"
                id="dev-session-launch-harness"
                value={chosen().installation.family}
                disabled={launching()}
                onChange={(event) => pick({ harnessId: event.currentTarget.value })}
                options={families().map((family) => ({ value: family, label: family }))}
              />
              <Show when={models().length > 0}>
                <Label for="dev-session-launch-model">Model</Label>
                <NativeSelect
                  size="sm"
                  wrapperClass="max-w-64"
                  id="dev-session-launch-model"
                  value={chosen().modelId ?? ''}
                  disabled={launching()}
                  onChange={(event) =>
                    pick({
                      harnessId: chosen().installation.family,
                      ...(event.currentTarget.value ? { modelId: event.currentTarget.value } : {}),
                    })
                  }
                  options={[
                    { value: '', label: 'Harness default' },
                    ...models().map((model) => ({ value: model.id, label: model.displayName })),
                  ]}
                />
              </Show>
            </div>
          )}
        </Show>
      </Show>
      <Label for="dev-session-launch-prompt" class="sr-only">
        First message
      </Label>
      <Textarea
        id="dev-session-launch-prompt"
        rows={4}
        placeholder="What should the agent work on? (optional)"
        value={prompt()}
        disabled={launching()}
        onInput={(event) => setPrompt(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void launch()
          }
        }}
      />
      <Show when={error()}>
        <p role="alert" class="text-sm text-destructive">
          {error()}
        </p>
      </Show>
      <div class="flex flex-wrap gap-2">
        <Button
          type="button"
          disabled={launching() || facts.loading || !choice()}
          onClick={() => void launch()}
        >
          {launching() ? 'Starting…' : 'Start agent'}
        </Button>
        <Button type="button" variant="outline" onClick={() => props.onShowTerminal()}>
          Show as terminal
        </Button>
      </div>
    </section>
  )
}
