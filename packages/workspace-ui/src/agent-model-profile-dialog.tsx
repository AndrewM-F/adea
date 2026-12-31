// Create, edit or delete a named model and effort profile for a signed-in workspace's Agents
// (adea#437). A profile names a model on the workspace's machine and an optional effort; Agents
// that pick it run their next turns with it, unless the person picks another model in the chat.
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type { ApiAgentModelProfile, ApiAgentModelProfileInput } from '@adea-ai/api-client'
import type { ApiModelThinkingLevel } from '@adea-ai/api-client/model-connections'
import { createNoticeToast, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createMemo, createSignal, onCleanup, onSettled, Show, untrack } from 'solid-js'

import {
  modelProfileChoiceValue,
  projectModelProfileChoices,
  type ModelProfileChoice,
  type ModelProfileChoicesProjection,
} from './agent-model-profile-projection'
import { effortLabel } from './agent-profile-model'
import type { SelectableModel } from './lead-model-state'

/** What the dialogs need of the workspace's client. */
export type AgentModelProfilesService = Readonly<{
  list(): Promise<readonly ApiAgentModelProfile[]>
  /** The models the workspace's machine can run now. */
  models(): Promise<readonly SelectableModel[]>
  create(input: ApiAgentModelProfileInput): Promise<readonly ApiAgentModelProfile[]>
  update(
    profileId: string,
    input: ApiAgentModelProfileInput & Readonly<{ expectedRevision: number }>
  ): Promise<readonly ApiAgentModelProfile[]>
  remove(profileId: string): Promise<readonly ApiAgentModelProfile[]>
}>

type ModelChoice = ModelProfileChoice
type EffortChoice = Readonly<{ value: ApiModelThinkingLevel | ''; label: string }>

const NO_MODELS: readonly SelectableModel[] = []
const NO_LEVELS: readonly ApiModelThinkingLevel[] = []

/** The model choices: the machine's models, and a saved one it no longer lists, kept as is. */
export function modelProfileChoices(
  models: readonly SelectableModel[],
  saved?: Pick<ApiAgentModelProfile, 'connectionRef' | 'providerModel' | 'thinkingLevel'>
): ModelChoice[] {
  return projectModelProfileChoices(models, saved).choices
}

/** The effort choices for a model: Auto (the model's default) and each level it runs at. */
export function effortChoices(levels: readonly ApiModelThinkingLevel[]): EffortChoice[] {
  const choices: EffortChoice[] = [{ value: '', label: effortLabel(null) }]
  const count = levels.length
  for (let index = 0; index < count; index++) {
    const level = levels[index]!
    choices.push({ value: level, label: effortLabel(level) })
  }
  return choices
}

function reconcileEffortChoices(
  previous: readonly EffortChoice[] | undefined,
  levels: readonly ApiModelThinkingLevel[],
  extra: ApiModelThinkingLevel | undefined
): readonly EffortChoice[] {
  const count = levels.length + (extra ? 1 : 0)
  if (previous && previous.length === count + 1) {
    let same = previous[0]!.value === '' && previous[0]!.label === effortLabel(null)
    for (let index = 0; same && index < levels.length; index++) {
      const level = levels[index]!
      const choice = previous[index + 1]!
      if (choice.value !== level || choice.label !== effortLabel(level)) same = false
    }
    if (same && extra) {
      const choice = previous[levels.length + 1]
      if (!choice || choice.value !== extra || choice.label !== effortLabel(extra)) same = false
    }
    if (same) return previous
  }
  const priorByValue = new Map<string, EffortChoice>()
  for (const choice of previous ?? []) {
    if (!priorByValue.has(choice.value)) priorByValue.set(choice.value, choice)
  }
  const choiceFor = (value: ApiModelThinkingLevel | ''): EffortChoice => {
    const label = value === '' ? effortLabel(null) : effortLabel(value)
    const prior = priorByValue.get(value)
    return prior && prior.label === label ? prior : { value, label }
  }
  const choices: EffortChoice[] = [choiceFor('')]
  for (let index = 0; index < levels.length; index++) choices.push(choiceFor(levels[index]!))
  if (extra) choices.push(choiceFor(extra))
  return choices
}

function profileIdMatchingName(
  profiles: readonly ApiAgentModelProfile[],
  name: string
): string | null {
  const target = name.toLowerCase()
  const count = profiles.length
  for (let index = 0; index < count; index++) {
    const profile = profiles[index]!
    if (profile.name.toLowerCase() === target) return profile.id ?? null
  }
  return null
}

const refusalCode = (error: unknown) =>
  typeof error === 'object' && error !== null
    ? ((error as { code?: unknown }).code ?? (error as { body?: { code?: unknown } }).body?.code)
    : undefined

/** Which toast a refused save or delete shows. */
export function modelProfileErrorCopy(error: unknown, action: 'saved' | 'deleted'): string {
  const code = refusalCode(error)
  if (code === 'AGENT_MODEL_PROFILE_NAME_TAKEN') return 'Another profile has this name.'
  if (code === 'AGENT_MODEL_PROFILE_CONFLICT') return 'This profile changed. Open it again.'
  if (code === 'AGENT_MODEL_PROFILE_LIMIT') return 'You have the most profiles allowed.'
  return `Profile could not be ${action}. Try again.`
}

/** What deleting a profile does, for the number of Agents that run with it now. */
export function modelProfileDeleteCopy(agentCount: number): string {
  if (agentCount <= 0) return 'No agents use it.'
  if (agentCount === 1)
    return '1 agent uses it. It goes back to the default model from its next turn.'
  return `${agentCount} agents use it. They go back to the default model from their next turn.`
}

export function AgentModelProfileDialog(props: {
  service: AgentModelProfilesService
  /** The profile to edit; absent creates one. */
  profile?: ApiAgentModelProfile
  onClose: () => void
  /** The list after the change, and the profile that was saved (none after a delete). */
  onSaved: (profiles: readonly ApiAgentModelProfile[], savedId: string | null) => void
  /** A change was refused: the profile may have changed elsewhere since the list was read. */
  onRefused?: () => void
}) {
  const editing = () => props.profile
  const [models, setModels] = createSignal<readonly SelectableModel[]>()
  const [modelsFailed, setModelsFailed] = createSignal(false)
  const [name, setName] = createSignal(untrack(() => props.profile?.name ?? ''))
  const [modelValue, setModelValue] = createSignal(
    untrack(() =>
      props.profile
        ? modelProfileChoiceValue(props.profile.connectionRef, props.profile.providerModel)
        : ''
    )
  )
  const [effort, setEffort] = createSignal<ApiModelThinkingLevel | ''>(
    untrack(() => props.profile?.thinkingLevel ?? '')
  )
  const [busy, setBusySignal] = createSignal(false)
  let nameField: HTMLElement | undefined
  // A save or delete that failed gives focus back, the confirmation that asked for it being gone.
  const setBusy = keepFocusWhile(setBusySignal, () => nameField)
  const [failure, setFailure] = createSignal<string>()
  createNoticeToast(() => failure(), { key: 'agent-model-profile-error' })
  let alive = true
  onCleanup(() => (alive = false))
  onSettled(() => {
    void props.service
      .models()
      .then((list) => alive && setModels(list))
      .catch(() => {
        if (!alive) return
        setModels([])
        setModelsFailed(true)
        setFailure('Couldn’t load the models on your machine. Try again.')
      })
  })
  // A profile refresh can hand over a fresh object with the same pick; only a changed pick
  // needs to rebuild the model choices and the Select's nodes.
  const savedModelProfile = createMemo<ApiAgentModelProfile | undefined>(() => props.profile, {
    equals: (previous, next) =>
      previous === next ||
      (previous !== undefined &&
        next !== undefined &&
        previous.connectionRef === next.connectionRef &&
        previous.providerModel === next.providerModel &&
        previous.thinkingLevel === next.thinkingLevel),
  })
  const projection = createMemo<ModelProfileChoicesProjection>((previous) =>
    projectModelProfileChoices(models() ?? NO_MODELS, savedModelProfile(), previous)
  )
  const choices = () => projection().choices
  const chosenModel = createMemo<ModelChoice | undefined>(() =>
    projection().choiceByValue.get(modelValue())
  )
  const trimmedName = createMemo(() => name().trim())
  const modelLevels = createMemo(() => chosenModel()?.levels ?? NO_LEVELS)
  // A saved effort the machine doesn't list for the model stays, rather than saving as Auto.
  const unlistedEffort = createMemo(() => {
    const level = effort()
    if (!level) return undefined
    return modelLevels().includes(level) ? undefined : level
  })
  const efforts = createMemo<readonly EffortChoice[]>((previous) =>
    reconcileEffortChoices(previous, modelLevels(), unlistedEffort())
  )
  const chosenEffort = createMemo<EffortChoice>(() => {
    const level = effort()
    const choicesForModel = efforts()
    const count = choicesForModel.length
    for (let index = 0; index < count; index++) {
      const choice = choicesForModel[index]!
      if (choice.value === level) return choice
    }
    return choicesForModel[0]!
  })
  const ready = () => Boolean(trimmedName() && chosenModel())
  const run = async (
    work: () => Promise<readonly ApiAgentModelProfile[]>,
    savedName: string | null,
    profileName: string,
    action: 'saved' | 'deleted'
  ) => {
    if (busy()) return
    setBusy(true)
    setFailure(undefined)
    try {
      const profiles = await work()
      notifySuccess(`${profileName} was ${action}`, { key: 'agent-model-profile-saved' })
      props.onSaved(
        profiles,
        savedName === null ? null : profileIdMatchingName(profiles, savedName)
      )
    } catch (error) {
      props.onRefused?.()
      if (alive) setFailure(modelProfileErrorCopy(error, action))
    } finally {
      if (alive) setBusy(false)
    }
  }
  const save = () => {
    const model = chosenModel()
    const inputName = trimmedName()
    if (!model || !inputName) return
    const input: ApiAgentModelProfileInput = {
      name: inputName,
      connectionRef: model.connectionRef,
      providerModel: model.providerModel,
      thinkingLevel: chosenEffort().value || null,
    }
    const current = editing()
    void run(
      () =>
        current
          ? props.service.update(current.id, { ...input, expectedRevision: current.revision })
          : props.service.create(input),
      inputName,
      inputName,
      'saved'
    )
  }
  const remove = () => {
    const current = editing()
    if (current) void run(() => props.service.remove(current.id), null, current.name, 'deleted')
  }
  return (
    <ModalDialog
      open
      onClose={() => props.onClose()}
      title={editing() ? `Edit ${editing()!.name}` : 'New profile'}
      class="max-w-md"
      size="fit"
      footer={
        <>
          <Show when={editing()}>
            {(profile) => (
              <AlertDialog>
                <AlertDialogTrigger
                  as={Button}
                  type="button"
                  variant="ghost"
                  disabled={busy()}
                  class="mr-auto"
                >
                  Delete…
                </AlertDialogTrigger>
                <AlertDialogContent class="grid-cols-1">
                  <AlertDialogHeader class="min-w-0">
                    <AlertDialogTitle>
                      <span
                        class="block truncate"
                        title={profile().name}
                      >{`Delete ${profile().name}?`}</span>
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                      {modelProfileDeleteCopy(profile().agentCount)}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel as={Button} type="button" variant="outline">
                      Cancel
                    </AlertDialogCancel>
                    <AlertDialogAction
                      as={Button}
                      type="button"
                      variant="destructive"
                      disabled={busy()}
                      onClick={remove}
                    >
                      Delete profile
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
          </Show>
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button type="button" disabled={busy() || !ready()} onClick={save}>
            {editing() ? 'Save profile' : 'Create profile'}
          </Button>
        </>
      }
    >
      <div class="flex min-w-0 flex-col gap-4">
        <FormField label="Name">
          <Input
            ref={(element) => (nameField = element)}
            maxlength={40}
            value={name()}
            placeholder="Fast and cheap"
            onInput={(event) => setName(event.currentTarget.value)}
          />
        </FormField>
        <FormField label="Model">
          <Select<ModelChoice>
            options={choices()}
            value={chosenModel() ?? null}
            onChange={(choice) => {
              if (!choice) return
              setModelValue(choice.value)
              if (effort() && !choice.levels.includes(effort() as ApiModelThinkingLevel))
                setEffort('')
            }}
            optionValue="value"
            optionTextValue="label"
            placeholder={
              !models() || choices().length
                ? 'Choose'
                : modelsFailed()
                  ? 'Couldn’t load models'
                  : 'No models on your machine'
            }
            disabled={!models() || !choices().length}
            itemComponent={(item) => (
              <SelectItem item={item.item} class="[&>div]:min-w-0">
                <span class="flex min-w-0 items-baseline gap-2">
                  <span class="max-w-full shrink-0 truncate">{item.item.rawValue.label}</span>
                  <span class="min-w-0 truncate text-xs text-muted-foreground">
                    {item.item.rawValue.detail}
                  </span>
                </span>
              </SelectItem>
            )}
          >
            <SelectTrigger class="w-full" aria-label="Model">
              <SelectValue>
                {(state) => (
                  <span class="truncate">
                    {(state.selectedOption() as ModelChoice | undefined)?.label}
                  </span>
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectContent />
          </Select>
        </FormField>
        <FormField label="Effort">
          <Select<EffortChoice>
            options={efforts()}
            value={chosenEffort()}
            onChange={(choice) => choice && setEffort(choice.value)}
            optionValue="value"
            optionTextValue="label"
            disabled={!chosenModel() || efforts().length < 2}
            itemComponent={(item) => (
              <SelectItem item={item.item}>{item.item.rawValue.label}</SelectItem>
            )}
          >
            <SelectTrigger class="w-full" aria-label="Effort">
              <SelectValue>
                {(state) => (
                  <span class="truncate">
                    {(state.selectedOption() as EffortChoice | undefined)?.label}
                  </span>
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectContent />
          </Select>
        </FormField>
        <Text variant="caption" tone="muted">
          Higher effort uses your budget faster.
        </Text>
      </div>
    </ModalDialog>
  )
}
