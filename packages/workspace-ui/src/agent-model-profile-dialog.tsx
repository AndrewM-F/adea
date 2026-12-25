// Create, edit or delete a named model and effort profile for a signed-in workspace's Agents
// (adea#437). A profile names a model on the workspace's machine and an optional effort; Agents
// that pick it run their next turns with it, unless the person picks another model in the chat.
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type { ApiAgentModelProfile, ApiAgentModelProfileInput } from '@adea-ai/api-client'
import type { ApiModelThinkingLevel } from '@adea-ai/api-client/model-connections'
import { createNoticeToast, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { modelDisplayName, providerName } from '@adea-ai/types/model-providers'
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

type ModelChoice = Readonly<{
  value: string
  label: string
  detail: string
  connectionRef: string
  providerModel: string
  levels: readonly ApiModelThinkingLevel[]
}>
type EffortChoice = Readonly<{ value: ApiModelThinkingLevel | ''; label: string }>

const SEPARATOR = '\u0000'
const choiceOf = (model: SelectableModel): ModelChoice => ({
  value: `${model.choice.connectionRef}${SEPARATOR}${model.choice.providerModel}`,
  label: modelDisplayName(model.choice.providerModel),
  detail: providerName(model.provider),
  connectionRef: model.choice.connectionRef,
  providerModel: model.choice.providerModel,
  levels: model.thinkingLevels ?? [],
})

/** The model choices: the machine's models, and a saved one it no longer lists, kept as is. */
export function modelProfileChoices(
  models: readonly SelectableModel[],
  saved?: Pick<ApiAgentModelProfile, 'connectionRef' | 'providerModel' | 'thinkingLevel'>
): ModelChoice[] {
  const choices = models.map(choiceOf)
  if (
    saved &&
    !choices.some(
      (choice) =>
        choice.connectionRef === saved.connectionRef && choice.providerModel === saved.providerModel
    )
  )
    choices.push({
      value: `${saved.connectionRef}${SEPARATOR}${saved.providerModel}`,
      label: modelDisplayName(saved.providerModel),
      detail: 'Not available',
      connectionRef: saved.connectionRef,
      providerModel: saved.providerModel,
      levels: saved.thinkingLevel ? [saved.thinkingLevel] : [],
    })
  return choices
}

/** The effort choices for a model: Auto (the model's default) and each level it runs at. */
export function effortChoices(levels: readonly ApiModelThinkingLevel[]): EffortChoice[] {
  return [
    { value: '', label: effortLabel(null) },
    ...levels.map((level) => ({ value: level, label: effortLabel(level) })),
  ]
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
        ? `${props.profile.connectionRef}${SEPARATOR}${props.profile.providerModel}`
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
  const choices = createMemo(() => modelProfileChoices(models() ?? [], props.profile))
  const chosenModel = () => choices().find((choice) => choice.value === modelValue())
  const efforts = createMemo(() => {
    // A saved effort the machine doesn't list for the model stays, rather than saving as Auto.
    const level = effort()
    const levels = chosenModel()?.levels ?? []
    return effortChoices(level && !levels.includes(level) ? [...levels, level] : levels)
  })
  const chosenEffort = () => efforts().find((choice) => choice.value === effort()) ?? efforts()[0]!
  const ready = () => Boolean(name().trim() && chosenModel())
  const run = async (
    work: () => Promise<readonly ApiAgentModelProfile[]>,
    savedId: (profiles: readonly ApiAgentModelProfile[]) => string | null,
    profileName: string,
    action: 'saved' | 'deleted'
  ) => {
    if (busy()) return
    setBusy(true)
    setFailure(undefined)
    try {
      const profiles = await work()
      notifySuccess(`${profileName} was ${action}`, { key: 'agent-model-profile-saved' })
      props.onSaved(profiles, savedId(profiles))
    } catch (error) {
      props.onRefused?.()
      if (alive) setFailure(modelProfileErrorCopy(error, action))
    } finally {
      if (alive) setBusy(false)
    }
  }
  const save = () => {
    const model = chosenModel()
    if (!model || !name().trim()) return
    const input: ApiAgentModelProfileInput = {
      name: name().trim(),
      connectionRef: model.connectionRef,
      providerModel: model.providerModel,
      thinkingLevel: chosenEffort().value || null,
    }
    const current = editing()
    const byName = (profiles: readonly ApiAgentModelProfile[]) =>
      profiles.find((profile) => profile.name.toLowerCase() === input.name.toLowerCase())?.id ??
      null
    void run(
      () =>
        current
          ? props.service.update(current.id, { ...input, expectedRevision: current.revision })
          : props.service.create(input),
      byName,
      input.name,
      'saved'
    )
  }
  const remove = () => {
    const current = editing()
    if (current)
      void run(
        () => props.service.remove(current.id),
        () => null,
        current.name,
        'deleted'
      )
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
