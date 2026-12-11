/**
 * Dev view's New Thread page: what a chat session shows before an agent runs in it.
 *
 * Ported to Solid from t3code (https://github.com/pingdotgg/t3code, MIT, Copyright (c) 2026
 * T3 Tools Inc.) at revision b883156e269de2002873aebdef6019f336b687a7:
 * - apps/web/src/components/ChatView.tsx: the draft-hero layout, a headline above a centered
 *   composer with the context strip under the card.
 * - apps/web/src/components/chat/DraftHeroProjectHeading.tsx: "What should we build in <project>?"
 * - apps/web/src/components/chat/ComposerSurface.tsx ContextStrip and BranchToolbar.tsx: the row
 *   naming where the agent runs.
 * T3's composer card, ProviderModelPicker (provider-grouped, searchable, with effort) and send
 * button map onto @adea-ai/ui's MessageComposer and ModelSelector, which already do the same job
 * here. React and T3's stores are replaced by Solid and Adea's launch facts. See NOTICE.
 */
import { createAsyncResource } from '../lib/async-resource'
import { createSignal, onSettled, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { GitBranch, Monitor, SquareTerminal } from '@lucide/solid'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { MessageComposer } from '@adea-ai/ui/components/conversation'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import {
  queueTuiPrompt,
  type ChatConversation,
  type ChatConversationModel,
  type LiveHarnessOffer,
} from '@adea-ai/dev-view/chat'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { defaultEffortLevel, HARNESS_EFFORT_LABELS, offeredEffortLevels } from '@adea-ai/types'
import { HarnessMark, harnessDisplayName } from '@adea-ai/workspace-ui/harness-mark'
import { harnessOrder, sortByHarnessOrder } from '@adea-ai/workspace-ui/harness-order'
import {
  launchSelectionMemory,
  rememberLaunchEffort,
  rememberedLaunchEffort,
  rememberLaunchSelection,
} from '@adea-ai/workspace-ui/launch-selection-memory'

import {
  deviceLaunchChoice,
  deviceLaunchInput,
  readLaunchFacts,
  rememberedLaunchFacts,
  type LaunchFacts,
  type LaunchInstallation,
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

/** One selector row per harness model, plus the harness's own default, grouped by harness. */
const OPTION_SEPARATOR = '\u0000'
const optionId = (family: string, modelId: string | undefined) =>
  `${family}${OPTION_SEPARATOR}${modelId ?? ''}`
function parseOptionId(id: string): Readonly<{ harnessId: string; modelId?: string }> {
  const [harnessId = '', modelId = ''] = id.split(OPTION_SEPARATOR)
  return modelId ? { harnessId, modelId } : { harnessId }
}

const effortOptions = (levels: readonly string[]) =>
  levels.map((level) => ({
    id: level,
    label: (HARNESS_EFFORT_LABELS as Readonly<Record<string, string>>)[level] ?? level,
  }))

/**
 * The launchable harness models as the shared ModelSelector's options: one tab per harness, in the
 * order the person arranged them in Settings › Providers (`order`), each tab listing that harness's
 * models. A harness that lists none offers its own default instead, so every tab has a choice.
 * "Default" is not a row here: it picks the harness too, so it is the selector's footer.
 */
export function newThreadModelOptions(
  installations: readonly LaunchInstallation[],
  order: readonly string[] = harnessOrder.order()
): ModelOption[] {
  const options: ModelOption[] = []
  const seen = new Set<string>()
  const sorted = sortByHarnessOrder(installations, (entry) => entry.family, order)
  for (const installation of sorted) {
    const provider = harnessDisplayName(installation.family)
    const listsModels = sorted.some(
      (entry) => entry.family === installation.family && entry.models.length > 0
    )
    const defaultId = optionId(installation.family, undefined)
    if (!listsModels && !seen.has(defaultId)) {
      seen.add(defaultId)
      const levels = offeredEffortLevels(installation.family)
      options.push({
        id: defaultId,
        // No model named: the harness starts on its own default (`deviceLaunchInput`).
        label: 'Default model',
        provider,
        ...(levels.length > 0 ? { efforts: effortOptions(levels) } : {}),
      })
    }
    for (const model of installation.models) {
      const id = optionId(installation.family, model.id)
      if (seen.has(id)) continue
      seen.add(id)
      const levels = offeredEffortLevels(installation.family, model)
      options.push({
        id,
        label: model.displayName,
        provider,
        ...(levels.length > 0 ? { efforts: effortOptions(levels) } : {}),
      })
    }
  }
  return options
}

const liveOffers = new WeakMap<LaunchInstallation, LiveHarnessOffer>()

/**
 * One installation's models and reasoning levels for Chat UI over its running TUI (the session's
 * model pills). Built once per installation read, so the selector keeps its identity.
 */
export function liveHarnessOffer(installation: LaunchInstallation): LiveHarnessOffer {
  const known = liveOffers.get(installation)
  if (known) return known
  const provider = harnessDisplayName(installation.family)
  const offer: LiveHarnessOffer = {
    family: installation.family,
    name: provider,
    models: installation.models.map((model) => {
      const levels = offeredEffortLevels(installation.family, model)
      return {
        id: model.id,
        label: model.displayName,
        provider,
        ...(levels.length > 0 ? { efforts: effortOptions(levels) } : {}),
      }
    }),
  }
  liveOffers.set(installation, offer)
  return offer
}

export function DevSessionLaunch(
  props: Readonly<{
    client: Pick<AgentHqApiClient, 'getWorkspace'>
    runtime: DevRuntimeService
    model: Pick<ChatConversationModel, 'launch'>
    conversation: ChatConversation
    workspaceId: string
    /** The project's name for the headline; the headline drops it while unknown. */
    projectName?: string
    /** The branch the session's worktree has checked out, for the context row. */
    branch?: string
    onLaunched(conversation: ChatConversation): void
    onShowTerminal(): void
    /**
     * Chat shows over the terminal a CLI starts in (the agent pane), so it types a first message
     * into a CLI with no structured driver itself and shows the reply as a chat turn.
     */
    typesIntoTerminal?: boolean
  }>
): JSX.Element {
  const [selection, setSelection] = createSignal<LaunchSelection>(launchSelectionMemory().last)
  const [prompt, setPrompt] = createSignal('')
  // The workspace's own model rule applies at launch (the model's `initialModel`); the page only
  // needs this machine's harnesses and which profile the session runs as.
  // The last read for this workspace is shown at once and re-read behind it: the machine's
  // harnesses are not read again, on screen, for every session that opens.
  // A one-time seed for this mount; the read below follows the session.
  const remembered = untrack(() =>
    rememberedLaunchFacts(props.conversation.scope, props.workspaceId)
  )
  const readFacts = (): Promise<LaunchFacts> =>
    readLaunchFacts({
      client: props.client,
      runtime: props.runtime,
      scope: props.conversation.scope,
      workspaceId: props.workspaceId,
      readDefaultModel: async () => ({ kind: 'harness_default' }),
    })
  const sessionId = () => props.conversation.runtimeSessionId
  const [facts, factsActions] = remembered
    ? createAsyncResource(sessionId, readFacts, { initialValue: remembered })
    : createAsyncResource(sessionId, readFacts)
  const rereadFacts = () => factsActions.refetch()
  /** The facts on hand: the fresh read, or the remembered one while a re-read is in flight. */
  const known = (): LaunchFacts | undefined =>
    facts.state === 'ready' || facts.state === 'refreshing' ? facts.latest : undefined
  const installations = () => known()?.installations ?? []
  const choice = () => deviceLaunchChoice(installations(), selection())
  const effortLevels = () => {
    const chosen = choice()
    return offeredEffortLevels(
      chosen?.installation.family,
      chosen?.installation.models.find((model) => model.id === chosen.modelId)
    )
  }
  /** Always a real level: the pick (or the last one for this harness), else its own default. */
  const effort = () => {
    const level = selection().effort ?? rememberedLaunchEffort(choice()?.installation.family)
    return effortLevels().some((offered) => offered === level)
      ? level
      : defaultEffortLevel(choice()?.installation.family, effortLevels())
  }

  const launch = async () => {
    const current = known()
    const chosen = choice()
    if (!current) throw new Error('This machine’s harnesses are still being read.')
    if (!chosen) throw new Error('No harness ready. Check Settings › Agents.')
    const level = effort()
    const text = prompt().trim()
    // Chat UI is a view of the harness's own TUI: the harness starts in the terminal under this
    // chat, whatever structured mode it also has, so Agent view can flip to the TUI and back on
    // the same live session. Chat types the first message in once the CLI is up, so the message
    // and its reply read as a turn here.
    const intoTerminal = props.typesIntoTerminal === true
    const typed = intoTerminal && text !== ''
    // The composer keeps the draft and shows a rejection as its own error.
    const launched = await props.model.launch(props.conversation.runtimeSessionId, {
      ...deviceLaunchInput(current, chosen, typed ? '' : text, crypto.randomUUID()),
      ...(intoTerminal ? { attachTerminal: true } : {}),
      ...(level ? { effort: level } : {}),
    })
    if (typed) queueTuiPrompt(launched.runtimeSessionId, text)
    props.onLaunched(launched)
  }

  const [input, setInput] = createSignal<HTMLTextAreaElement>()
  onSettled(() => input()?.focus())

  const blockedReason = () =>
    !known() && facts.loading
      ? ''
      : facts.state === 'errored'
        ? 'This machine’s harnesses could not be read.'
        : choice()
          ? undefined
          : 'No harness ready. Check Settings › Agents.'

  return (
    // ChatView.tsx draft hero: the composer is centered and the headline sits out of flow above it.
    <section
      class="relative flex h-full w-full min-w-0 items-center overflow-y-auto px-4"
      aria-label="New thread"
      data-dev-session-launch=""
    >
      <div class="relative mx-auto w-full max-w-3xl">
        <div class="absolute inset-x-0 bottom-full pb-4">
          <DraftHeroProjectHeading projectName={props.projectName} />
        </div>

        <MessageComposer
          value={prompt()}
          onValueChange={setPrompt}
          onSubmit={launch}
          inputRef={setInput}
          inputId="dev-session-launch-prompt"
          inputLabel="First message"
          placeholder="Ask anything. The agent starts in this session’s worktree."
          submitLabel="Start agent"
          disabled={blockedReason() !== undefined && (known() !== undefined || !facts.loading)}
          leading={
            <ModelSelector
              label="Harness, model and effort"
              layout="tabs"
              providerIcon={(provider) => (
                <HarnessMark
                  harnessId={
                    installations().find(
                      (installation) => harnessDisplayName(installation.family) === provider
                    )?.family ?? provider
                  }
                  name={provider}
                  class="size-4"
                />
              )}
              models={newThreadModelOptions(installations())}
              value={(() => {
                const chosen = choice()
                return chosen && !chosen.workspaceDefault
                  ? optionId(chosen.installation.family, chosen.modelId)
                  : undefined
              })()}
              footer={{
                label: 'Default',
                selected: choice()?.workspaceDefault === true,
                icon: (() => {
                  const chosen = choice()
                  return chosen?.workspaceDefault ? (
                    <HarnessMark
                      harnessId={chosen.installation.family}
                      name={harnessDisplayName(chosen.installation.family)}
                      class="size-4"
                    />
                  ) : undefined
                })(),
                onSelect: () => {
                  setSelection({})
                  rememberLaunchSelection({})
                },
              }}
              effort={effort()}
              disabledReason={blockedReason()}
              onChange={(id) => {
                const next = parseOptionId(id)
                setSelection(next)
                rememberLaunchSelection(next)
              }}
              onEffortChange={(level) => {
                const family = choice()?.installation.family
                if (!family) return
                setSelection({ ...selection(), effort: level })
                rememberLaunchEffort(family, level)
              }}
            />
          }
          status={
            <>
              <Show when={!known() && facts.loading}>
                <Spinner size="inline" label="Reading this machine’s harnesses" />
              </Show>
              <Show when={facts.state === 'errored' || ((known() || !facts.loading) && !choice())}>
                <p>
                  <Button type="button" variant="link" size="sm" onClick={() => void rereadFacts()}>
                    {facts.state === 'errored' ? 'Try again' : 'Check again'}
                  </Button>
                </p>
              </Show>
            </>
          }
        />

        {/* ComposerSurface.ContextStrip + BranchToolbar: where the agent runs. */}
        <div
          data-slot="composer-context-strip"
          class="flex w-full items-center gap-3 px-2 pt-1 text-sm text-muted-foreground"
        >
          <span class="inline-flex items-center gap-1.5">
            <Monitor class="size-4" aria-hidden="true" />
            Local
          </span>
          <Show when={props.branch}>
            {(branch) => (
              <span class="inline-flex min-w-0 items-center gap-1.5" title={branch()}>
                <GitBranch class="size-4 shrink-0" aria-hidden="true" />
                <span class="truncate">{branch()}</span>
              </span>
            )}
          </Show>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            class="ms-auto"
            onClick={() => props.onShowTerminal()}
          >
            <SquareTerminal aria-hidden="true" />
            Terminal
          </Button>
        </div>
      </div>
    </section>
  )
}

/**
 * T3's DraftHeroProjectHeading: one line ("What should we build in <project>?") when it fits
 * the container, otherwise the project name stacks under the question.
 */
function DraftHeroProjectHeading(props: Readonly<{ projectName?: string }>): JSX.Element {
  const [container, setContainer] = createSignal<HTMLDivElement>()
  const [inline, setInline] = createSignal<HTMLSpanElement>()
  const [fitsInline, setFitsInline] = createSignal(false)
  onSettled(() => {
    const outer = container()
    const line = inline()
    if (!outer || !line || typeof ResizeObserver === 'undefined') return
    // Measure the full inline heading independently of its current layout, so moving the
    // name below it cannot make the fit check oscillate.
    const update = () =>
      setFitsInline(line.getBoundingClientRect().width <= outer.getBoundingClientRect().width)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(outer)
    observer.observe(line)
    return () => observer.disconnect()
  })

  return (
    <Show
      when={props.projectName}
      fallback={
        <h1 class="w-full text-center text-2xl font-normal tracking-tight text-foreground sm:text-3xl">
          What should we build?
        </h1>
      }
    >
      {(name) => (
        <div ref={setContainer} class="group/draft-hero relative w-full" data-inline={fitsInline()}>
          <span
            aria-hidden="true"
            class="pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden"
          >
            <span
              ref={setInline}
              class="flex w-max items-baseline gap-2 text-3xl font-normal tracking-tight whitespace-nowrap"
            >
              <span>What should we build in</span>
              <span>
                <span class="font-medium">{name()}</span>?
              </span>
            </span>
          </span>
          <h1 class="flex w-full flex-col items-center justify-center gap-2 text-center text-2xl font-normal tracking-tight text-foreground sm:text-3xl lg:group-data-[inline=true]/draft-hero:flex-row">
            <span class="max-w-full lg:group-data-[inline=true]/draft-hero:shrink-0">
              What should we build
              <span class="lg:group-data-[inline=true]/draft-hero:hidden">?</span>
              <span class="hidden lg:group-data-[inline=true]/draft-hero:inline"> in</span>
            </span>
            <span class="flex max-w-full min-w-0 items-baseline justify-center text-base tracking-normal lg:group-data-[inline=true]/draft-hero:text-3xl lg:group-data-[inline=true]/draft-hero:tracking-tight">
              <span class="block min-w-0 truncate font-medium">{name()}</span>
              <span class="hidden shrink-0 lg:group-data-[inline=true]/draft-hero:inline">?</span>
            </span>
          </h1>
        </div>
      )}
    </Show>
  )
}
