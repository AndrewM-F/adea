/*
 * The model, reasoning and folder of a Roam session, as the pills every composer has. They show
 * what Roam says is set, and change it there; nothing is remembered here.
 */
import {
  ComposerEffortPill,
  ComposerMenuPill,
  ComposerPill,
} from '@adea-ai/dev-view/chat/composer-controls'
import { PathPicker, type PathBrowse } from '@adea-ai/dev-view/path-picker'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamSpend } from '@adea-ai/types/roam/spend'
import type { RoamFilesOps } from '@adea-ai/types/roam/files'
import type {
  RoamLocation,
  RoamMachines,
  RoamModelChoice,
  RoamModels,
  RoamSessionOps,
  RoamThinking,
} from '@adea-ai/types/roam/sessions'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Folder } from '@lucide/solid'
import type { JSX } from '@solidjs/web'
import { createEffect, createMemo, createSignal, Show, untrack, type Accessor } from 'solid-js'

import { openLeadTurnSpendSettings } from '../lead-turn-spend-toast'
import { modelMaker, ProviderMark } from '../provider-mark'
import { roamFailure, SPEND_CAP } from './session-words'

type Sessions = RoamConnection<RoamSessionOps & RoamFilesOps>
const THINKING: readonly Readonly<{ id: RoamThinking; label: string }>[] = [
  { id: 'off', label: 'Off' },
  { id: 'minimal', label: 'Minimal' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' },
  { id: 'max', label: 'Max' },
]

export type RoamChoices = Readonly<{
  models: Accessor<RoamModels | undefined>
  machines: Accessor<RoamMachines | undefined>
  failed: Accessor<boolean>
  reload(): void
}>

/** The models and machines to choose from, read once for a session (or for a new one). */
export function readRoamChoices(
  roam: Accessor<Sessions>,
  session: Accessor<string | undefined>
): RoamChoices {
  const [models, setModels] = createSignal<RoamModels>()
  const [machines, setMachines] = createSignal<RoamMachines>()
  const [failed, setFailed] = createSignal(false)
  const [round, setRound] = createSignal(0)
  createEffect(
    () => [roam(), session(), round()] as const,
    ([connection, id]) => {
      const controller = new AbortController()
      const read = <T,>(work: Promise<T>, set: (value: T) => void) =>
        work.then(
          (value) => {
            if (!controller.signal.aborted) set(value)
          },
          () => {
            if (!controller.signal.aborted) setFailed(true)
          }
        )
      setFailed(false)
      void read(
        connection.call('sessions.models', id ? { session: id } : {}, {
          signal: controller.signal,
        }),
        (value) => setModels(value)
      )
      void read(connection.call('sessions.machines', {}, { signal: controller.signal }), (value) =>
        setMachines(value)
      )
      return () => controller.abort()
    }
  )
  return { models, machines, failed, reload: () => setRound((count) => count + 1) }
}

const FOLDS = {
  '34rem':
    'contents @max-[34rem]/composer:[&_[data-control-label]]:hidden @max-[34rem]/composer:[&_button>svg:last-child:not(:first-child)]:hidden',
  '36rem':
    'contents @max-[36rem]/composer:[&_[data-control-label]]:hidden @max-[36rem]/composer:[&_button>svg:last-child:not(:first-child)]:hidden',
  '47rem':
    'contents @max-[47rem]/composer:[&_[data-control-label]]:hidden @max-[47rem]/composer:[&_button>svg:last-child:not(:first-child)]:hidden',
} as const

/**
 * A pill that is only its icon in a composer narrower than `below`, sooner than every pill is. Its
 * tooltip says the rest. The model's name keeps the room.
 */
export function RoamFoldingPill(props: { below: keyof typeof FOLDS; children: JSX.Element }) {
  return <div class={FOLDS[props.below]}>{props.children}</div>
}

const modelId = (choice: Readonly<{ provider: string; model: string }>) =>
  JSON.stringify([choice.provider, choice.model])

/** The model's name and window, when Roam lists it. */
export function modelOf(
  models: RoamModels | undefined,
  choice: RoamModelChoice | null | undefined
) {
  if (!choice) return undefined
  const provider = models?.providers.find(({ id }) => id === choice.provider)
  const model = provider?.models.find(({ id }) => id === choice.model)
  return model ? { ...model, provider: provider!.name } : undefined
}

const WORKSPACE_PAYS = 'Paid by the workspace'
const isPaid = ({ paidBy }: RoamModels['providers'][number]) => paidBy === 'workspace'

/** Whether the workspace pays here: for this choice, or with none for any model on offer. */
export const workspacePays = (models: RoamModels | undefined, choice?: RoamModelChoice) =>
  (models?.providers ?? []).some(
    (provider) => isPaid(provider) && (!choice || provider.id === choice.provider)
  )

/** The first model that can be used, for a new session before anyone chose. Where the workspace pays
 * it is the workspace's: a person's own account is only ever used when they pick it. */
export function firstModel(models: RoamModels | undefined): RoamModelChoice | undefined {
  const providers = models?.providers ?? []
  for (const provider of workspacePays(models) ? providers.filter(isPaid) : providers)
    if (provider.available && provider.models[0])
      return {
        provider: provider.id,
        model: provider.models[0].id,
        thinking: provider.models[0].reasoning ? 'medium' : 'off',
      }
  return undefined
}

export function RoamModelControl(props: {
  choices: RoamChoices
  value: RoamModelChoice | null | undefined
  spend: RoamSpend | undefined
  /** While the agent works its buttons take room, and the reasoning shows as its icon sooner. */
  working?: boolean
  /** Absent: the choice is only shown. */
  onChange?: (choice: RoamModelChoice) => void
}) {
  // At the cap Roam offers no models: that is not a missing key, and it ends when the cap is raised.
  const capped = () => props.spend?.state === 'reached'
  let stale = false
  createEffect(
    () => props.spend?.state,
    (state) => {
      if (state === 'reached') stale = true
      else if (state === 'open' && stale) {
        stale = false
        untrack(() => props.choices).reload()
      }
    }
  )
  // Who pays is said only where there is more than one answer.
  const heading = (provider: RoamModels['providers'][number]) => {
    if (isPaid(provider)) return WORKSPACE_PAYS
    return workspacePays(props.choices.models()) ? `${provider.name}, paid by you` : provider.name
  }
  const listed = createMemo<ModelOption[]>(() =>
    (props.choices.models()?.providers ?? []).flatMap((provider) =>
      provider.available
        ? provider.models.map((model) => ({
            id: modelId({ provider: provider.id, model: model.id }),
            label: model.name,
            provider: heading(provider),
          }))
        : [
            {
              id: `${provider.id}:unavailable`,
              label: 'Models could not be read',
              provider: heading(provider),
              disabledReason: 'This provider did not answer',
            },
          ]
    )
  )
  const options = () =>
    capped()
      ? listed().map((each) =>
          each.provider === WORKSPACE_PAYS ? each : { ...each, disabledReason: SPEND_CAP.reached }
        )
      : listed()
  // Whose mark a model wears. The workspace's own entry is no company: its models are.
  const markOf = (id: string) => {
    const [providerId = '', model = ''] = id.startsWith('[')
      ? (JSON.parse(id) as [string, string])
      : [id.replace(/:unavailable$/, '')]
    const provider = props.choices.models()?.providers.find((each) => each.id === providerId)
    const maker = provider && isPaid(provider) && modelMaker(model)
    return (
      <ProviderMark
        providerId={maker || providerId}
        name={provider?.name ?? providerId}
        class="size-4"
      />
    )
  }
  const current = () => modelOf(props.choices.models(), props.value)
  const shown = () => {
    if (props.value) return current() ? modelId(props.value) : props.value.model
    return capped() ? SPEND_CAP.reached : undefined
  }
  return (
    <>
      <ModelSelector
        label="Model"
        searchThreshold={0}
        models={options()}
        value={shown()}
        modelIcon={(model) => markOf(model.id)}
        footer={
          capped()
            ? { label: SPEND_CAP.raise, onSelect: openLeadTurnSpendSettings }
            : props.choices.failed()
              ? { label: 'Read the models again', onSelect: () => props.choices.reload() }
              : undefined
        }
        onChange={
          props.onChange
            ? (id) => {
                const [provider, model] = JSON.parse(id) as [string, string]
                const reasoning = modelOf(props.choices.models(), {
                  provider,
                  model,
                  thinking: 'off',
                })?.reasoning
                const before = props.value?.thinking
                props.onChange?.({
                  provider,
                  model,
                  thinking: reasoning ? (before && before !== 'off' ? before : 'medium') : 'off',
                })
              }
            : undefined
        }
      />
      <Show when={current()?.reasoning && props.value}>
        {(value) => (
          <RoamFoldingPill below={props.working ? '36rem' : '34rem'}>
            <ComposerEffortPill
              options={THINKING}
              value={value().thinking}
              onChange={
                props.onChange
                  ? (level) => {
                      const thinking = THINKING.find(({ id }) => id === level)?.id
                      if (thinking) props.onChange?.({ ...value(), thinking })
                    }
                  : undefined
              }
            />
          </RoamFoldingPill>
        )}
      </Show>
    </>
  )
}

const lastPart = (folder: string) => {
  const last = folder.split(/[\\/]/).findLast(Boolean) ?? folder
  // Roam names the empty folder it makes for a session with an id.
  return /^[\da-f]{8}-[\da-f-]{27}$/i.test(last) ? 'Own folder' : last
}

/** Where the agent works: a machine and a folder on it. */
export function RoamLocationControl(props: {
  roam: Sessions
  choices: RoamChoices
  value: RoamLocation | null | undefined
  /** What no folder means here, such as a new empty one. */
  none?: string
  onNone?: () => void
  onChange?: (location: RoamLocation) => void
}) {
  const [choosing, setChoosing] = createSignal(false)
  const machines = () =>
    (props.choices.machines()?.machines ?? []).filter(
      ({ access, agentsWork }) => access === 'use' && agentsWork
    )
  const machine = () => machines().find(({ id }) => id === props.value?.machine)
  const text = () => (props.value ? lastPart(props.value.folder) : (props.none ?? 'No folder'))
  return (
    <>
      <ComposerMenuPill
        label="Folder"
        title={
          props.value
            ? `Folder on ${machine()?.name ?? 'its machine'}: ${props.value.folder}`
            : 'Folder'
        }
        text={text()}
        icon={<Folder aria-hidden="true" />}
        disabled={!props.onChange || machines().length === 0}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>Where the agent works</DropdownMenuLabel>
          <Show when={props.value}>
            {(value) => (
              <DropdownMenuItem disabled>
                <span class="flex min-w-0 flex-col">
                  <span class="truncate" title={value().folder}>
                    {value().folder}
                  </span>
                  <span class="text-muted-foreground truncate text-xs" title={machine()?.name}>
                    {machine()?.name ?? 'Its machine is not available'}
                  </span>
                </span>
              </DropdownMenuItem>
            )}
          </Show>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <Show when={props.onNone && props.value}>
          <DropdownMenuItem onSelect={() => props.onNone?.()}>{props.none}</DropdownMenuItem>
        </Show>
        <DropdownMenuItem onSelect={() => setChoosing(true)}>Choose a folder…</DropdownMenuItem>
      </ComposerMenuPill>
      <Show when={choosing()}>
        <RoamFolderDialog
          roam={props.roam}
          machines={machines()}
          initial={props.value ?? undefined}
          onClose={() => setChoosing(false)}
          onChoose={(location) => {
            setChoosing(false)
            props.onChange?.(location)
          }}
        />
      </Show>
    </>
  )
}

/** Every folder in one folder. Empty when it cannot be listed; what was found by name still shows. */
const listFolders = (roam: Sessions, at: { machine: string; workspace?: string }, path: string) =>
  new Promise<readonly string[]>((resolve) => {
    let stop: (() => void) | undefined
    const done = (names: readonly string[]) => {
      clearTimeout(timer)
      resolve(names)
      // The first event can come before `watch` returns its stop.
      queueMicrotask(() => stop?.())
    }
    const timer = setTimeout(() => done([]), 5000)
    stop = roam.watch(
      'files.list',
      { ...at, path, folders: true, hidden: true },
      {
        onEvent(event) {
          if (event.kind === 'read')
            done(event.entries.flatMap(({ kind, name }) => (kind === 'directory' ? [name] : [])))
          else if (event.kind === 'failed') done([])
        },
        onEnd: () => done([]),
      }
    )
  })

/** One folder's folders, for the path field every other folder choice uses. */
export function browseRoamFolders(roam: Sessions, machine: string, session?: string): PathBrowse {
  const list = (folder?: string) =>
    roam.call('sessions.folders', { machine, ...(folder ? { folder } : {}) })
  let home: Promise<string> | undefined
  const inHome = async (rest: string) => {
    home ??= list().then(({ folder }) => folder)
    // A failed read is asked for again.
    home.catch(() => {
      home = undefined
    })
    return joinPath(await home, rest)
  }
  return async (path) => {
    try {
      const found =
        path === '~/'
          ? await list()
          : await list(path.startsWith('~/') ? await inHome(path.slice(2)) : path)
      // Roam finds the best few by name, links included; the listing has the rest.
      const all = await listFolders(
        roam,
        { machine, ...(session ? { workspace: session } : {}) },
        found.folder
      )
      const names = [...new Set([...found.folders, ...all])].toSorted((a, b) => a.localeCompare(b))
      return {
        parentPath: found.folder,
        entries: names.map((name) => ({ name, fullPath: joinPath(found.folder, name) })),
      }
    } catch (error) {
      const missing =
        error instanceof RoamError && (error.code === 'invalid' || error.code === 'not_found')
      throw new Error(
        missing
          ? 'There is no such folder on this machine.'
          : roamFailure(error, 'open this folder'),
        { cause: error }
      )
    }
  }
}

const joinPath = (folder: string, name: string) => {
  const slash = /^([a-zA-Z]:|\\\\)/.test(folder) ? '\\' : '/'
  return /[\\/]$/.test(folder) ? folder + name : folder + slash + name
}

/** Names a folder on one of the machines. */
function RoamFolderDialog(props: {
  roam: Sessions
  machines: RoamMachines['machines']
  initial: RoamLocation | undefined
  onClose: () => void
  onChoose: (location: RoamLocation) => void
}) {
  const known = untrack(() =>
    props.machines.some(({ id }) => id === props.initial?.machine) ? props.initial : undefined
  )
  const [machine, setMachine] = createSignal(
    known?.machine ?? untrack(() => props.machines[0]?.id ?? '')
  )
  const [path, setPath] = createSignal(known?.folder ?? '')
  const [checking, setChecking] = createSignal(false)
  const [failure, setFailure] = createSignal<string>()
  createNoticeToast(failure, { key: 'roam-folder' })
  const browse = createMemo(() => browseRoamFolders(props.roam, machine()))
  // The folder is read first, so that a wrong path is said here and not by the agent.
  const choose = async (typed: string) => {
    if (!typed.trim() || checking()) return
    setFailure(undefined)
    setChecking(true)
    try {
      const { parentPath } = await browse()(typed.trim() === '~' ? '~/' : typed.trim())
      props.onChoose({ machine: machine(), folder: parentPath })
    } catch (error) {
      setFailure(error instanceof Error ? error.message : undefined)
    } finally {
      setChecking(false)
    }
  }
  return (
    <ModalDialog
      open
      onClose={props.onClose}
      title="Choose a folder"
      description="The agent reads, changes and runs things in this folder."
    >
      <div class="flex flex-col gap-4">
        <Show when={props.machines.length > 1}>
          <div class="flex min-w-0">
            <ComposerPill
              label="Machine"
              value={machine()}
              options={props.machines.map(({ id, name }) => ({ value: id, label: name }))}
              onChange={(id) => {
                setPath('')
                setMachine(id)
              }}
            />
          </div>
        </Show>
        {/* The dialog cuts off what leaves it, so the list of folders has its room inside. */}
        <div class="min-h-72">
          <PathPicker
            aria-label="Folder"
            placeholder="Type / or ~/ to look through the folders"
            value={path()}
            onValueChange={setPath}
            browse={browse()}
          />
        </div>
        <div class="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={checking() || !path().trim()}
            onClick={() => void choose(path())}
          >
            Use this folder
          </Button>
        </div>
      </div>
    </ModalDialog>
  )
}
