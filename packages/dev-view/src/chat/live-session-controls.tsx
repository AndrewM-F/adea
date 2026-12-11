// The model and reasoning pills of Chat UI over a live harness session: the same selector as a new
// session's composer, showing what the harness in the TUI runs. A pick is the harness's own command
// (`/model`, `/effort`, `/thinking`) typed into that TUI, so the session, its process and its
// conversation stay the same. A harness whose TUI takes no such command shows its model read-only.
import { createSignal, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import { defaultEffortLevel } from '@adea-ai/types'
import { HarnessMark } from '../harness-mark'
import { ComposerEffortPill } from './composer-controls'
import {
  liveEffortCommand,
  liveModelCommand,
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

type LiveChoice = Readonly<{ modelId?: string; effort?: string }>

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
    launchedModelId?: string
    launchedEffort?: string
    offer: LiveHarnessOffer
    /** The harness is working on a reply: a typed command would land inside its turn. */
    busy: boolean
    /** Types a line into the TUI and presses Enter. */
    send: (text: string) => Promise<void>
  }>
): JSX.Element {
  const [choice, setChoice] = createSignal<LiveChoice>(choices.get(props.harnessRunId) ?? {})
  const [sending, setSending] = createSignal(false)
  const [error, setError] = createSignal<string | undefined>()
  const remember = (next: LiveChoice) => {
    choices.set(props.harnessRunId, next)
    setChoice(next)
  }
  const familyEfforts = () =>
    props.offer.models.find((model) => model.efforts !== undefined)?.efforts
  const models = (): readonly ModelOption[] => {
    const listed = props.offer.models
    if (props.launchedModelId !== undefined || choice().modelId !== undefined) return listed
    // A run on the harness's own default: that is what the selector shows until a model is picked.
    const efforts = familyEfforts()
    return [
      {
        id: LIVE_DEFAULT_MODEL,
        label: 'Default model',
        provider: props.offer.name,
        ...(efforts ? { efforts } : {}),
      },
      ...listed,
    ]
  }
  const modelId = () => choice().modelId ?? props.launchedModelId ?? LIVE_DEFAULT_MODEL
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
    props.launchedEffort ??
    defaultEffortLevel(
      props.offer.family,
      effortOptions().map((option) => option.id)
    )
  // Reasoning is its own pill beside the model, as in a new session's composer.
  const selectorModels = () =>
    models().map(({ efforts: _efforts, ...model }) => model) as readonly ModelOption[]
  // While the harness works on a reply a typed command would land inside its turn, so the pills
  // state the choice and wait.
  const changeable = () => liveSessionTakesChanges(props.offer.family) && !props.busy && !sending()
  const type = async (command: string | undefined, next: LiveChoice) => {
    if (command === undefined || sending()) return
    setSending(true)
    setError(undefined)
    try {
      await props.send(command)
      remember(next)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The terminal did not take the change.')
    } finally {
      setSending(false)
    }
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
                void type(liveModelCommand(props.offer.family, id), { ...choice(), modelId: id })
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
      <Show when={error()}>
        {(message) => (
          <span role="alert" class="truncate text-xs text-destructive">
            {message()}
          </span>
        )}
      </Show>
    </div>
  )
}
