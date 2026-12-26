// The model and reasoning pills of Chat UI over a live harness session: the same selector as a new
// session's composer, showing what the harness in the TUI runs. A pick is the harness's own command
// (`/model`, `/effort`, `/thinking`) typed into that TUI, so the session, its process and its
// conversation stay the same. A harness whose TUI takes no such command shows its model read-only.
import { modelDisplayName } from '@adea-ai/types/model-providers'
import { createEffect, createSignal, onCleanup } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { createNoticeToast, notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import { defaultEffortLevel } from '@adea-ai/types'
import { HarnessMark } from '../harness-mark'
import { ComposerEffortPill } from './composer-controls'
import {
  liveSettingsKey,
  readSharedLiveSettings,
  writeSharedLiveSettings,
} from './live-session-settings'
import {
  liveEffortCommand,
  liveModelCommand,
  liveModelSideEffect,
  liveSessionTakesChanges,
} from './model/live-session-commands'

/** What one harness installed on this machine offers: its family, name, and models with levels. */
export type LiveHarnessOffer = Readonly<{
  family: string
  name: string
  models: readonly ModelOption[]
}>

/** The selector row for a run that named no model: it runs on the harness's own default. */
export const LIVE_DEFAULT_MODEL = 'harness-default'

/**
 * A pick typed into the TUI, with what the harness's log said when it was made: once the log says
 * something newer (the harness took the pick, or the person changed it in the TUI), the log wins.
 */
type LiveChoice = Readonly<{
  modelId?: string | undefined
  effort?: string | undefined
  basisModelId?: string | undefined
  basisEffort?: string | undefined
}>

/** A readable name for a model id the harness's inventory does not list: `claude-opus-5-5` reads "Claude Opus 5.5". */
export const liveModelLabel = modelDisplayName

/**
 * What the person switched each live run to, by harness run id: the run's `run.created` still
 * names what it was launched with, and a remount (Agent view toggled, pane moved) must not show
 * that again.
 */
const choices = new Map<string, LiveChoice>()

export function LiveSessionModelControls(
  props: Readonly<{
    harnessRunId: string
    /** What the run was launched with; undefined model means the harness's own default. */
    launchedModelId?: string | undefined
    launchedEffort?: string | undefined
    /** What the harness's own session log says it runs on now; wins over the launch facts. */
    observedModelId?: string | undefined
    observedEffort?: string | undefined
    offer: LiveHarnessOffer
    /** The harness is working on a reply: a typed command would land inside its turn. */
    busy: boolean
    /** Types a line into the TUI and presses Enter. */
    send: (text: string) => Promise<void>
  }>
): JSX.Element {
  const [stored, setChoice] = createSignal<LiveChoice>(choices.get(props.harnessRunId) ?? {})
  // A pick stands until the log reports something other than what it said when the pick was made.
  const choice = (): LiveChoice => {
    const pick = stored()
    return {
      modelId: pick.basisModelId === props.observedModelId ? pick.modelId : undefined,
      effort: pick.basisEffort === props.observedEffort ? pick.effort : undefined,
    }
  }
  const [sending, setSending] = createSignal(false)
  const [error, setError] = createSignal<string | undefined>()
  createNoticeToast(error, { key: 'live-session-controls-error' })
  const remember = (next: LiveChoice) => {
    const pick: LiveChoice = {
      ...next,
      basisModelId: props.observedModelId,
      basisEffort: props.observedEffort,
    }
    choices.set(props.harnessRunId, pick)
    setChoice(pick)
  }
  // What another window of this session knows the run runs on (a pop-out opened after the log's
  // last report never sees it): used only below what this window knows itself.
  const [shared, setShared] = createSignal(readSharedLiveSettings(props.harnessRunId))
  if (typeof window !== 'undefined') {
    const onStorage = (event: StorageEvent) => {
      if (event.key === liveSettingsKey(props.harnessRunId))
        setShared(readSharedLiveSettings(props.harnessRunId))
    }
    window.addEventListener('storage', onStorage)
    onCleanup(() => window.removeEventListener('storage', onStorage))
  }
  // What this window knows from a pick or the log is shared with the other windows.
  createEffect(
    () => ({
      modelId: choice().modelId ?? props.observedModelId,
      effort: choice().effort ?? props.observedEffort,
    }),
    (known) => writeSharedLiveSettings(props.harnessRunId, known)
  )
  /** The model the session runs on, as far as anything says: a pick, the log, another window, then the launch. */
  const currentModelId = () =>
    choice().modelId ?? props.observedModelId ?? shared()?.modelId ?? props.launchedModelId
  const familyEfforts = () =>
    props.offer.models.find((model) => model.efforts !== undefined)?.efforts
  const models = (): readonly ModelOption[] => {
    const listed = props.offer.models
    const current = currentModelId()
    if (current !== undefined && listed.some((model) => model.id === current)) return listed
    // The harness runs a model its inventory does not list (its own default, or one picked in the
    // TUI): shown by its own id. Before the log names one, the harness's default.
    const efforts = familyEfforts()
    return [
      {
        id: current ?? LIVE_DEFAULT_MODEL,
        label: current !== undefined ? liveModelLabel(current) : `${props.offer.name} default`,
        provider: props.offer.name,
        ...(efforts ? { efforts } : {}),
      },
      ...listed,
    ]
  }
  const modelId = () => currentModelId() ?? LIVE_DEFAULT_MODEL
  /** The selected model's levels, as the reasoning pill lists them. */
  const effortOptions = () =>
    (models().find((model) => model.id === modelId())?.efforts ?? familyEfforts() ?? []).map(
      (level) =>
        typeof level === 'string'
          ? { id: level, label: level }
          : { id: level.id, label: level.label ?? level.id }
    )
  const effort = () =>
    choice().effort ??
    props.observedEffort ??
    shared()?.effort ??
    props.launchedEffort ??
    defaultEffortLevel(
      props.offer.family,
      effortOptions().map((option) => option.id)
    )
  // Reasoning is its own pill beside the model, as in a new session's composer.
  const selectorModels = () =>
    models().map(({ efforts: _efforts, ...model }) => model) as readonly ModelOption[]
  // While the harness works on a reply a typed command would land inside its turn, so the pills
  // state the choice and wait. Not for its own typing, which `type` guards: swapping the pill just
  // picked from would take the keyboard's place with it.
  const changeable = () => liveSessionTakesChanges(props.offer.family) && !props.busy
  const type = async (command: string | undefined, next: LiveChoice): Promise<boolean> => {
    if (command === undefined || sending()) return false
    setSending(true)
    setError(undefined)
    try {
      await props.send(command)
      remember(next)
      return true
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The terminal did not take the change.')
      return false
    } finally {
      setSending(false)
    }
  }
  const pickModel = async (id: string) => {
    const label = props.offer.models.find((model) => model.id === id)?.label ?? liveModelLabel(id)
    const changed = await type(liveModelCommand(props.offer.family, id), {
      ...choice(),
      modelId: id,
    })
    const also = changed ? liveModelSideEffect(props.offer.family, label) : undefined
    if (also)
      notifyInfo(also, {
        key: 'live-session-model-default',
        description: 'Its /model command saves the choice as your default.',
      })
  }
  return (
    <div
      class="flex min-w-0 items-center gap-0.5"
      role="group"
      aria-label="Session model"
      data-chat-live-model=""
    >
      <ModelSelector
        label="Model"
        models={selectorModels()}
        value={modelId()}
        searchThreshold={0}
        providerIcon={(provider) => (
          <HarnessMark harnessId={props.offer.family} name={provider} class="size-4" />
        )}
        {...(changeable()
          ? {
              onChange: (id: string) => {
                if (id === modelId() || id === LIVE_DEFAULT_MODEL) return
                void pickModel(id)
              },
            }
          : {})}
      />
      <ComposerEffortPill
        options={effortOptions()}
        value={effort()}
        {...(changeable()
          ? {
              onChange: (level: string) => {
                if (level === effort()) return
                void type(liveEffortCommand(props.offer.family, level), {
                  ...choice(),
                  effort: level,
                })
              },
            }
          : {})}
      />
    </div>
  )
}
