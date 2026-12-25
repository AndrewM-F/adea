import '@adea-ai/app-ui/dev-view.css'

/*
 * The Dev sidebar's small dialogs (ADR 0011), loaded on first use: naming a
 * worktree, project or branch, confirming archive and delete with the exact
 * cleanup plan, and project settings with the repository registry. Adding a
 * project lives in ./project-picker. Composed only from published primitives; the
 * runtime and cloud calls arrive as callbacks.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type { WorkspaceAccent } from '@adea-ai/types'
import {
  EXECUTION_MODE_LABELS,
  EXECUTION_MODES,
  type ExecutionMode,
  type ExecutionModeCapability,
} from '@adea-ai/types/execution-mode'
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import {
  For,
  Show,
  Loading,
  createSignal,
  createUniqueId,
  onCleanup,
  onSettled,
  type Accessor,
  untrack,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import type { NavMenuItem, NavMenuItemId } from '@adea-ai/workspace-nav/adapters'
import {
  ProjectActionsSection,
  ProjectIdentityFields,
} from '@adea-ai/workspace-nav/project-identity-fields'

import type { DevProjectNames } from '../platform'
import { saveProjectExecutionMode } from '../machines/machine-execution'
import { PathPicker } from '../path-picker/path-picker'
import { pathBrowseFor } from '../path-picker/path-browser'
import { createOutcome } from './dialog-outcome'
import {
  readProjectDefaults,
  sameProjectDefault,
  saveProjectDefaults,
  type ProjectDefaults,
  type ProjectDefaultsSelection,
} from './project-defaults'

// Here so the first ask loads the dialogs' chunk, not one more file of its own.
export { CloseRunningPanes } from '../layout/close-running-panes'

const RepoRegistryPanel = lazy(() =>
  import('./repo-registry-panel').then((module) => ({ default: module.RepoRegistryPanel }))
)

/** A failure message, or undefined on success (the dialog then closes). */
type Outcome = Promise<string | undefined>

/** One required text field: a worktree title, a project name, or a branch name. */
export function DevNameDialog(props: {
  title: string
  description: string
  label: string
  initialValue?: string
  placeholder?: string
  confirmLabel: string
  /** Allow an empty value (clearing a title). */
  allowEmpty?: boolean
  maxLength?: number
  onSubmit: (value: string) => Outcome
  /**
   * A way out of a refusal the person can fix: shown after one when it reads true, and run
   * with the typed value. Resolving undefined closes the dialog; a message keeps it open.
   */
  recovery?: Accessor<{ label: string; run: (value: string) => Outcome } | undefined>
  onClose: () => void
}) {
  const [value, setValue] = createSignal(untrack(() => props.initialValue ?? ''))
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'dev-name' })
  const [busy, setBusy] = createSignal(false)
  const land = createOutcome((failure) => {
    if (failure) {
      setError(failure)
      holdBusy(false)
      return
    }
    setBusy(false)
    props.onClose()
  })
  const inputId = `dev-name-dialog-${createUniqueId()}`
  // A refusal keeps the dialog open: the button that was pressed takes the keyboard back.
  const holdBusy = keepFocusWhile(setBusy, () => document.getElementById(inputId))
  const ready = () => props.allowEmpty || value().trim() !== ''
  return (
    <ModalDialog open onClose={props.onClose} title={props.title} description={props.description}>
      <form
        class="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (!ready() || busy()) return
          holdBusy(true)
          setError(undefined)
          void props.onSubmit(value().trim()).then(land)
        }}
      >
        <div class="flex flex-col gap-2">
          <Label for={inputId}>{props.label}</Label>
          <Input
            id={inputId}
            value={value()}
            placeholder={props.placeholder}
            maxlength={props.maxLength ?? 120}
            autofocus
            aria-invalid={error() ? 'true' : undefined}
            onInput={(event) => setValue(event.currentTarget.value)}
          />
        </div>
        <Show when={error() ? props.recovery?.() : undefined} keyed>
          {(recovery) => (
            <Button
              type="button"
              variant="outline"
              disabled={busy()}
              onClick={() => {
                holdBusy(true)
                setError(undefined)
                void recovery.run(value().trim()).then(land)
              }}
            >
              {recovery.label}
            </Button>
          )}
        </Show>
        <Button type="submit" disabled={busy() || !ready()}>
          <Show when={busy()}>
            <Spinner size="inline" label={false} />
          </Show>
          {props.confirmLabel}
        </Button>
      </form>
    </ModalDialog>
  )
}

/**
 * Asks which of the secret-like files a repository's `.worktreeinclude` lists go into a new
 * worktree. None is ticked to start with. Answers once: the ticked paths, or undefined when the
 * dialog closes any other way, and then no worktree is made.
 */
export function DevSecretFilesDialog(props: {
  paths: readonly string[]
  onAnswer: (chosen: readonly string[] | undefined) => void
  onClose: () => void
}) {
  const [chosen, setChosen] = createSignal<readonly string[]>([])
  const answer = untrack(() => props.onAnswer)
  onCleanup(() => answer(undefined))
  return (
    <ModalDialog
      open
      size="fit"
      onClose={props.onClose}
      title="Copy files that may hold secrets?"
      description="This project's .worktreeinclude lists these files. Only the ones you tick are copied into the new worktree."
      footer={
        <>
          <Button type="button" variant="outline" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              answer(chosen())
              props.onClose()
            }}
          >
            Create worktree
          </Button>
        </>
      }
    >
      <div class="flex flex-col gap-2" data-slot="dev-secret-files">
        <For each={props.paths}>
          {(path) => (
            <Checkbox
              checked={chosen().includes(path)}
              onChange={(checked) =>
                setChosen((current) =>
                  checked ? [...current, path] : current.filter((entry) => entry !== path)
                )
              }
              label={path}
            />
          )}
        </For>
      </div>
    </ModalDialog>
  )
}

/**
 * Archive or delete confirmation. `steps` lists what the action will do (a
 * worktree delete names every cleanup step the host planned); a non-empty
 * `blockers` list keeps the action disabled and says why.
 */
export function DevConfirmDialog(props: {
  title: string
  description: string
  steps?: readonly string[]
  blockers?: readonly string[]
  /** Read-only preview of what the action removes; never enables the action. */
  consequences?: readonly string[]
  /** One extra thing the person may choose to do along with it, such as ending terminals. */
  option?: Readonly<{ label: string; checked: boolean; onChange: (checked: boolean) => void }>
  confirmLabel: string
  destructive?: boolean
  onConfirm: () => Outcome
  onClose: () => void
}) {
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'dev-confirm' })
  const [busy, setBusy] = createSignal(false)
  const holdBusy = keepFocusWhile(setBusy)
  const land = createOutcome((failure) => {
    if (failure) {
      setError(failure)
      holdBusy(false)
      return
    }
    setBusy(false)
    props.onClose()
  })
  const blocked = () => (props.blockers?.length ?? 0) > 0
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
    >
      <AlertDialogContent class="flex max-h-full flex-col overflow-hidden">
        {/* The words scroll with the steps, so a long path in a short window never pushes the
            buttons out of the dialog. */}
        <div class="dev-fitted-scroll">
          <AlertDialogHeader>
            <AlertDialogTitle>
              <span class="block truncate leading-normal" title={props.title}>
                {props.title}
              </span>
            </AlertDialogTitle>
            {/* What stops it is read with the question: the button it disables is never reached. */}
            <AlertDialogDescription as="div">
              <p>{props.description}</p>
              <For each={props.blockers}>
                {(blocker) => (
                  <Text as="p" data-dev-confirm-blockers>
                    {blocker}
                  </Text>
                )}
              </For>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Show when={(props.steps?.length ?? 0) > 0}>
            <ol class="flex list-decimal flex-col gap-1 ps-5" aria-label="Planned steps">
              <For each={props.steps}>
                {(step) => (
                  <li>
                    <Text variant="label">{step}</Text>
                  </li>
                )}
              </For>
            </ol>
          </Show>
          <Show when={(props.consequences?.length ?? 0) > 0}>
            <ul class="flex list-disc flex-col gap-1 ps-5" aria-label="Cleanup consequences">
              <For each={props.consequences}>
                {(consequence) => (
                  <li>
                    <Text variant="label">{consequence}</Text>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show when={props.option}>
            {(option) => (
              <Checkbox
                checked={option().checked}
                onChange={option().onChange}
                label={option().label}
                disabled={busy()}
                data-dev-confirm-option
              />
            )}
          </Show>
        </div>
        <AlertDialogFooter class="shrink-0">
          <AlertDialogCancel as={Button} type="button" variant="outline">
            Cancel
          </AlertDialogCancel>
          <Button
            type="button"
            variant={props.destructive ? 'destructive' : 'default'}
            disabled={busy() || blocked()}
            onClick={() => {
              holdBusy(true)
              setError(undefined)
              void props.onConfirm().then(land)
            }}
          >
            <Show when={busy()}>
              <Spinner size="inline" label={false} />
            </Show>
            {props.confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** The runtime the settings dialog's repository registry and defaults talk to. */
export type DevRepositoryFlowProps = Readonly<{
  scope: Scope
  execute(command: DevCommand): Promise<DevReply>
  knownProjectNames: readonly string[]
  announce(message: string): void
  pickFolder?: () => Promise<string | null | undefined>
}>

/** The project's execution mode override on this computer (adea#325), for its settings. */
export type DevProjectExecution = Readonly<{
  /** The override; absent uses the machine default. */
  mode?: ExecutionMode
  /** The binding's version, for the optimistic write. */
  version: number
  machineDefault: ExecutionMode
  capabilities: Readonly<Record<ExecutionMode, ExecutionModeCapability>>
}>

/** What the project settings dialog saves to the cloud project. */
export type DevProjectIdentity = Readonly<{
  name: string
  iconKey: string
  accent: WorkspaceAccent | null
}>

/**
 * Project settings: the project's name, icon and icon colour (shared with every
 * member), the directory it works in on this device, and the default harness
 * and model its new sessions launch with. A new default applies to sessions
 * started after it is saved; a session already running keeps what it started
 * with. Harness and model default to Inherit: no project record, so the
 * workspace and device defaults resolve as before. The local repositories bound
 * to the project stay manageable below, followed by Share, Archive and Delete.
 */
export function DevProjectSettingsDialog(
  props: Partial<DevRepositoryFlowProps> & {
    projectId: string
    identity: DevProjectIdentity
    /** The directory the project works in on this device, when a repository is bound. */
    directory?: string
    /** A managed clone lives with the runtime, not at a path on this device. */
    remote?: boolean
    bound: boolean
    projectNames?: DevProjectNames
    /** Share, Archive and Delete for this project, as the host offers them. */
    actions?: readonly NavMenuItem[]
    onAction?: (id: NavMenuItemId) => void
    /** The execution mode override; absent where the project has no binding on this computer. */
    execution?: DevProjectExecution
    /** Save the cloud identity; absent when the member cannot change it. */
    onSaveIdentity?: (identity: DevProjectIdentity) => Outcome
    /**
     * Open the authorize-and-import flow that binds a project with no directory yet:
     * Browse opens it empty, a typed path opens it with that path filled in.
     */
    onChangeDirectory: (typedPath?: string) => void
    onClose: () => void
  }
) {
  const [name, setName] = createSignal(untrack(() => props.identity.name))
  const [iconKey, setIconKey] = createSignal(untrack(() => props.identity.iconKey))
  const [accent, setAccent] = createSignal<WorkspaceAccent | null>(
    untrack(() => props.identity.accent)
  )
  const [defaults, setDefaults] = createSignal<ProjectDefaults>()
  const [defaultsUnavailable, setDefaultsUnavailable] = createSignal(false)
  const [harnessId, setHarnessId] = createSignal('')
  const [modelId, setModelId] = createSignal('')
  // '' is the machine default.
  const [executionMode, setExecutionMode] = createSignal<ExecutionMode | ''>(
    untrack(() => props.execution?.mode ?? '')
  )
  const executionSelectId = `dev-project-execution-${createUniqueId()}`
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'dev-project-settings' })
  const [busy, setBusy] = createSignal(false)
  const holdBusy = keepFocusWhile(setBusy)
  const land = createOutcome((failure) => {
    if (failure) {
      setError(failure)
      holdBusy(false)
      return
    }
    setBusy(false)
    props.onClose()
  })
  // Browse is the usual way to pick a directory; typing one is the fallback.
  // The field shows the bound directory until the member types a different one.
  const [typedDirectory, setTypedDirectory] = createSignal<string>()
  const shownDirectory = () =>
    props.remote
      ? 'Managed clone in the remote runtime'
      : (typedDirectory() ?? props.directory ?? '')
  const directoryChanged = () => {
    const typed = typedDirectory()?.trim()
    return Boolean(typed) && typed !== props.directory
  }
  const harnessSelectId = `dev-project-harness-${createUniqueId()}`
  const modelSelectId = `dev-project-model-${createUniqueId()}`
  const directoryId = `dev-project-directory-${createUniqueId()}`
  const runtimeReady = () => Boolean(props.scope && props.execute)
  const browseDirectories = pathBrowseFor(
    (command) => props.execute?.(command) ?? Promise.reject(new Error('unavailable')),
    () => props.scope
  )
  /** The native folder panel; without one, Browse opens the Add project folder browser. */
  const pickDirectory = async (): Promise<string | null | undefined> => {
    if (props.pickFolder) return props.pickFolder()
    props.onChangeDirectory()
    return null
  }

  onSettled(() => {
    const { scope, execute } = props
    if (!scope || !execute) return
    void readProjectDefaults(execute, scope, props.projectId).then((value) => {
      if (!value) {
        setDefaultsUnavailable(true)
        return
      }
      setDefaults(value)
      setHarnessId(value.current?.installationId ?? '')
      setModelId(value.current?.modelId ?? '')
    })
  })

  const models = () => defaults()?.harnesses.find((h) => h.installationId === harnessId())?.models
  const selection = (): ProjectDefaultsSelection | undefined =>
    harnessId() === ''
      ? undefined
      : { installationId: harnessId(), ...(modelId() ? { modelId: modelId() } : {}) }
  const identityChanged = () =>
    name().trim() !== props.identity.name ||
    iconKey() !== props.identity.iconKey ||
    accent() !== props.identity.accent
  const defaultsChanged = () =>
    defaults() !== undefined && !sameProjectDefault(defaults()?.current, selection())
  const executionChanged = () =>
    props.execution !== undefined && executionMode() !== (props.execution.mode ?? '')
  const dirty = () => identityChanged() || defaultsChanged() || executionChanged()

  const save = async () => {
    if (busy() || name().trim() === '' || !dirty()) return
    holdBusy(true)
    setError(undefined)
    let failure: string | undefined
    if (identityChanged() && props.onSaveIdentity)
      failure = await props.onSaveIdentity({
        name: name().trim(),
        iconKey: iconKey(),
        accent: accent(),
      })
    if (!failure && defaultsChanged() && props.scope && props.execute)
      failure = await saveProjectDefaults(
        props.execute,
        props.scope,
        props.projectId,
        defaults()?.current,
        selection()
      )
    if (!failure && executionChanged() && props.execution && props.scope && props.execute) {
      try {
        await saveProjectExecutionMode(
          props.execute,
          props.scope,
          { id: props.projectId, version: props.execution.version },
          executionMode() || null
        )
      } catch (problem) {
        failure = problem instanceof Error ? problem.message : 'The execution mode was not saved.'
      }
    }
    land(failure)
  }

  return (
    <ModalDialog
      open
      size="settings"
      onClose={props.onClose}
      title={`${props.identity.name} settings`}
      description="How this project looks, where it works on this device, and what its new sessions start with."
    >
      {/* The settings-size shell zeroes the content padding and pads only its
          header band; the body carries the shared settings-panel padding the
          workspace settings dialogs use. */}
      <form
        class="conventional-settings-panel flex flex-col gap-6"
        onSubmit={(event) => {
          event.preventDefault()
          void save()
        }}
      >
        <ProjectIdentityFields
          name={name()}
          onNameChange={setName}
          iconKey={iconKey()}
          onIconKeyChange={setIconKey}
          accent={accent()}
          onAccentChange={(value) => setAccent(value as WorkspaceAccent | null)}
          nameDisabled={!props.onSaveIdentity}
          disabled={!props.onSaveIdentity}
          automaticIcon
        />
        <Show when={runtimeReady()}>
          <section class="flex flex-col gap-3" aria-label="Directory">
            <Heading as="h3" size="subsection">
              Directory
            </Heading>
            <div class="flex items-center gap-2">
              {/* The shared path field: folder typeahead, and Browse for the native panel (or,
                  without one, the Add project palette's folder browser). */}
              <PathPicker
                id={directoryId}
                class="flex-1"
                aria-label="Project directory"
                readonly={props.remote || props.bound}
                placeholder="No directory on this device yet"
                value={shownDirectory()}
                onValueChange={setTypedDirectory}
                browse={browseDirectories}
                {...(props.remote || props.bound ? {} : { pick: pickDirectory })}
                browseLabel="Choose a folder"
                onCommit={(path) => {
                  const typed = path.trim()
                  if (typed && !props.bound) props.onChangeDirectory(typed)
                }}
              />
              <Show when={!props.remote && !props.bound && directoryChanged()}>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => props.onChangeDirectory(typedDirectory()?.trim())}
                >
                  Use this folder
                </Button>
              </Show>
            </div>
            <Text variant="caption" tone="muted">
              {props.bound
                ? 'A project keeps the folder it was added with. To work in another folder on this computer, add that folder as its own project.'
                : 'Browse for a folder, or type its path. The folder is authorized and its repository imported.'}
            </Text>
          </section>
          <section class="flex flex-col gap-3" aria-label="Defaults for new sessions">
            <Heading as="h3" size="subsection">
              Defaults for new sessions
            </Heading>
            <Show when={props.execution}>
              {(execution) => (
                <div class="flex flex-col gap-2">
                  <Label for={executionSelectId}>Execution mode</Label>
                  <NativeSelect
                    id={executionSelectId}
                    value={executionMode()}
                    onChange={(event) =>
                      setExecutionMode(event.currentTarget.value as ExecutionMode | '')
                    }
                    options={[
                      {
                        value: '',
                        label: `Machine default (${EXECUTION_MODE_LABELS[execution().machineDefault]})`,
                      },
                      ...EXECUTION_MODES.map((mode) => ({
                        value: mode,
                        label: EXECUTION_MODE_LABELS[mode],
                        disabled: execution().capabilities[mode].state === 'unsupported',
                      })),
                    ]}
                  />
                  {/* Why Worktree is off here while GitButler manages the checkout (#336 Q10). */}
                  <For
                    each={EXECUTION_MODES.flatMap((mode) => {
                      const capability = execution().capabilities[mode]
                      return capability.state === 'unsupported' &&
                        capability.reason === 'machine_mode'
                        ? [{ mode, hint: capability.hint }]
                        : []
                    })}
                  >
                    {(entry) => (
                      <Text variant="caption" tone="muted" data-project-mode-hint={entry.mode}>
                        {EXECUTION_MODE_LABELS[entry.mode]}: {entry.hint}
                      </Text>
                    )}
                  </For>
                </div>
              )}
            </Show>
            <Show
              when={!defaultsUnavailable()}
              fallback={
                <Text variant="caption" tone="muted">
                  The harness list is unavailable right now, so the defaults cannot be changed.
                </Text>
              }
            >
              <div class="grid gap-4 sm:grid-cols-2">
                <div class="flex flex-col gap-2">
                  <Label for={harnessSelectId}>Harness</Label>
                  <NativeSelect
                    id={harnessSelectId}
                    value={harnessId()}
                    disabled={defaults() === undefined}
                    onChange={(event) => {
                      setHarnessId(event.currentTarget.value)
                      setModelId('')
                    }}
                    options={[
                      { value: '', label: 'Inherit' },
                      ...(defaults()?.harnesses ?? []).map((harness) => ({
                        value: harness.installationId,
                        label: harness.name,
                      })),
                    ]}
                  />
                </div>
                <div class="flex flex-col gap-2">
                  <Label for={modelSelectId}>Model</Label>
                  <NativeSelect
                    id={modelSelectId}
                    value={modelId()}
                    disabled={harnessId() === ''}
                    onChange={(event) => setModelId(event.currentTarget.value)}
                    options={[
                      { value: '', label: 'Inherit' },
                      ...(models() ?? []).map((model) => ({
                        value: model.id,
                        label: model.displayName,
                      })),
                    ]}
                  />
                </div>
              </div>
              <Text variant="caption" tone="muted">
                Inherit uses the workspace or device default. A change applies to new sessions only;
                running sessions are not reconfigured.
              </Text>
            </Show>
          </section>
        </Show>
        <Button
          type="submit"
          class="self-start"
          disabled={busy() || name().trim() === '' || !dirty()}
        >
          <Show when={busy()}>
            <Spinner size="inline" label={false} />
          </Show>
          Save changes
        </Button>
        <Show when={runtimeReady() && props.bound}>
          <section class="flex flex-col gap-3" aria-label="Repositories">
            <Heading as="h3" size="subsection">
              Repositories
            </Heading>
            <Loading fallback={<LoadingSkeleton label="Loading repositories" count={2} />}>
              <RepoRegistryPanel
                scope={props.scope!}
                execute={props.execute!}
                announce={props.announce ?? (() => {})}
                projectNames={props.projectNames}
                projectId={props.projectId}
              />
            </Loading>
          </section>
        </Show>
        <ProjectActionsSection
          items={props.actions ?? []}
          onSelect={(id) => {
            props.onClose()
            props.onAction?.(id)
          }}
        />
      </form>
    </ModalDialog>
  )
}
