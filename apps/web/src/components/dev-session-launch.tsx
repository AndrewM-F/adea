/**
 * Dev view's new conversation: what a chat session shows before an agent runs in it. It is laid
 * out like Agent view's new conversation (new-conversation.tsx), one question over the composer.
 *
 * Ported to Solid from t3code (https://github.com/pingdotgg/t3code, MIT, Copyright (c) 2026
 * T3 Tools Inc.) at revision b883156e269de2002873aebdef6019f336b687a7:
 * - apps/web/src/components/chat/ComposerSurface.tsx ContextStrip and BranchToolbar.tsx: the row
 *   naming where the agent runs.
 * T3's composer card, ProviderModelPicker (provider-grouped, searchable, with effort) and send
 * button map onto @adea-ai/ui's MessageComposer and ModelSelector, which already do the same job
 * here. React and T3's stores are replaced by Solid and Adea's launch facts. See NOTICE.
 */
import { createAsyncResource } from '@adea-ai/state/async-resource'
import { createMemo, createSignal, onSettled, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { FolderOpen, GitBranch, Monitor, SquareTerminal } from '@lucide/solid'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { Button } from '@adea-ai/ui/components/ui/button'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { MessageComposer } from '@adea-ai/ui/components/conversation'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import {
  keepLaunchText,
  launchText,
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
  withLaunchableModels,
  type LaunchFacts,
  type LaunchInstallation,
  type LaunchSelection,
} from '../lib/dev-launch-decision'
import { isDesktopRuntime } from '../lib/desktop-bridge'
import { desktopProviderProfilesService } from '../lib/desktop-provider-profiles'
import type { ProviderProfile } from '@adea-ai/workspace-ui/platform'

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

/**
 * The accounts a harness can start under here. None in a Sandbox session: its harness runs on the
 * sign-in made inside the sandbox.
 */
export function launchAccounts(
  profiles: readonly ProviderProfile[],
  family: string | undefined,
  executionMode: ChatConversation['executionMode']
): readonly ProviderProfile[] {
  if (executionMode === 'sandbox') return []
  return profiles.filter((profile) => profile.signedIn && profile.family === family)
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
    /** The session's agent started by itself; this screen stays until chat can take the typing. */
    started?: boolean
  }>
): JSX.Element {
  const [selection, setSelection] = createSignal<LaunchSelection>(launchSelectionMemory().last)
  // Kept for the session as it is typed: its agent can start on its own (Dev view opens the
  // session's first terminal) and take this screen away, and the text goes on where it went.
  const [prompt, setPrompt] = createSignal(
    untrack(() => launchText(props.conversation.runtimeSessionId))
  )
  const typePrompt = (text: string) => {
    setPrompt(text)
    keepLaunchText(props.conversation.runtimeSessionId, text)
  }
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
  // A harness whose terminal takes no model offers none here, only its "Default model" row.
  const installations = createMemo(() =>
    withLaunchableModels(known()?.installations ?? [], props.typesIntoTerminal === true)
  )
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

  // The account the harness runs under (adea#403): the machine's own sign-in unless the person
  // picks one of the separate sign-ins kept for this harness. Only a terminal launch can carry one.
  const [profiles, setProfiles] = createSignal<readonly ProviderProfile[]>([])
  const [accountId, setAccountId] = createSignal('')
  onSettled(() => {
    if (!isDesktopRuntime()) return
    void desktopProviderProfilesService
      .list()
      .then((reply) => setProfiles(reply.profiles))
      .catch(() => setProfiles([]))
  })
  const launchesInTerminal = () =>
    props.typesIntoTerminal === true || (choice() !== undefined && !choice()!.installation.acp)
  const accountOptions = () =>
    launchesInTerminal()
      ? launchAccounts(profiles(), choice()?.installation.family, props.conversation.executionMode)
      : []
  const account = () => accountOptions().find((profile) => profile.id === accountId())

  const launch = async () => {
    if (props.started) {
      const text = prompt().trim()
      if (text === '') return
      keepLaunchText(sessionId(), '')
      queueTuiPrompt(sessionId(), text)
      props.onLaunched(props.conversation)
      return
    }
    const current = known()
    const chosen = choice()
    if (!current) throw new Error('This machine’s harnesses are still being read.')
    if (!chosen) throw new Error('No harness ready. Check Settings › Harnesses.')
    const level = effort()
    const text = prompt().trim()
    const launching = sessionId()
    // Chat UI is a view of the harness's own TUI: the harness starts in the terminal under this
    // chat, whatever structured mode it also has, so Agent view can flip to the TUI and back on
    // the same live session. Chat types the first message in once the CLI is up, so the message
    // and its reply read as a turn here.
    const intoTerminal = props.typesIntoTerminal === true
    const typed = intoTerminal && text !== ''
    // On its way now: the text must not also show up as unsent when the agent takes this screen.
    keepLaunchText(launching, '')
    // The composer keeps the draft and shows a rejection as its own error.
    const launched = await props.model
      .launch(props.conversation.runtimeSessionId, {
        ...deviceLaunchInput(current, chosen, typed ? '' : text, crypto.randomUUID(), intoTerminal),
        ...(level ? { effort: level } : {}),
        ...(account() ? { providerProfileId: account()!.id } : {}),
      })
      .catch((error: unknown) => {
        keepLaunchText(launching, text)
        throw error
      })
    if (typed) queueTuiPrompt(launched.runtimeSessionId, text)
    props.onLaunched(launched)
  }

  const [input, setInput] = createSignal<HTMLTextAreaElement>()
  onSettled(() => input()?.focus())

  const blockedReason = () =>
    props.started
      ? undefined
      : !known() && facts.loading
        ? ''
        : facts.state === 'errored'
          ? 'This machine’s harnesses could not be read.'
          : choice()
            ? undefined
            : 'No harness ready. Check Settings › Harnesses.'

  return (
    // Laid out like Agent view's new conversation: one question over a centered composer.
    <section
      class="flex h-full w-full min-w-0 flex-col items-center justify-center-safe gap-3.5 overflow-y-auto px-4 py-10 sm:px-10 sm:pb-20"
      aria-label="New conversation"
      data-dev-session-launch=""
    >
      <Heading as="h1" size="title" class="text-center">
        What should we work on?
      </Heading>
      <div class="flex w-full max-w-180 flex-col gap-1">
        <MessageComposer
          value={prompt()}
          onValueChange={typePrompt}
          onSubmit={launch}
          inputRef={setInput}
          inputId="dev-session-launch-prompt"
          inputLabel="Your first message"
          placeholder="Message your agent…"
          submitLabel="Start conversation"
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
          class="flex flex-wrap w-full items-center gap-3 px-2 pt-1 text-sm text-muted-foreground"
        >
          <span class="inline-flex items-center gap-1.5">
            <Monitor class="size-4" aria-hidden="true" />
            Local
          </span>
          <Show when={props.projectName}>
            {(name) => (
              <span class="inline-flex max-w-60 min-w-0 items-center gap-1.5" title={name()}>
                <FolderOpen class="size-4 shrink-0" aria-hidden="true" />
                <span class="truncate">{name()}</span>
              </span>
            )}
          </Show>
          <Show when={props.branch}>
            {(branch) => (
              <span class="inline-flex max-w-60 min-w-0 items-center gap-1.5" title={branch()}>
                <GitBranch class="size-4 shrink-0" aria-hidden="true" />
                <span class="truncate">{branch()}</span>
              </span>
            )}
          </Show>
          <Show when={accountOptions().length > 0}>
            <NativeSelect
              aria-label="Account"
              size="sm"
              data-slot="launch-account"
              value={account()?.id ?? ''}
              options={[
                { value: '', label: 'System sign-in' },
                ...accountOptions().map((profile) => ({ value: profile.id, label: profile.label })),
              ]}
              onChange={(event) => setAccountId(event.currentTarget.value)}
            />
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
