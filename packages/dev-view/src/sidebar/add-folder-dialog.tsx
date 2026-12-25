import '@adea-ai/app-ui/dev-view.css'

/*
 * Add on another machine (adea#316, adea#326): a project gets an instance on this computer or on
 * another machine, each bound to one folder there. This computer opens the folder picker; another
 * machine lists the folders already approved there that no project has, or takes a path to approve,
 * with the approved folders browsable as it is typed. Without a project it adds a new project on a
 * machine (the Add project palette's machine sources). Loaded on first use; the runtime calls
 * arrive as callbacks.
 */
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { For, Show, createMemo, createSignal, createUniqueId, untrack } from 'solid-js'

import { PathPicker } from '../path-picker/path-picker'
import type { PathBrowse } from '../path-picker/path-browser'
import { createOutcome } from './dialog-outcome'

/** A machine the folder can be on, with its approved folders that no project has yet. */
export type AddFolderMachine = Readonly<{
  machine: string
  title: string
  connected: boolean
  roots: readonly Readonly<{ id: string; label: string; path: string }>[]
}>

/** A failure message, or undefined when the folder was added (the dialog then closes). */
type Outcome = Promise<string | undefined>

export function AddFolderDialog(props: {
  /** The project gaining an instance; absent adds a new project on a machine. */
  projectName?: string
  machines: readonly AddFolderMachine[]
  /** The machine to open on. */
  initialMachine?: string
  /** Lists folders on a machine inside its approved folders, for the path's typeahead. */
  browseMachine?: (machine: string) => PathBrowse | undefined
  /** Picks a folder on this computer and adds it; resolves `cancelled` when none was picked. */
  addLocal?: () => Promise<string | undefined | 'cancelled'>
  /** Adds a path on this computer, where there is no folder picker. */
  addLocalPath?: (path: string) => Outcome
  addRoot: (rootId: string) => Outcome
  addRemotePath: (machine: string, path: string) => Outcome
  onClose: () => void
}) {
  const newProject = untrack(() => props.projectName === undefined)
  const [where, setWhere] = createSignal<'local' | 'remote'>(newProject ? 'remote' : 'local')
  const [machine, setMachine] = createSignal(
    untrack(() => props.initialMachine ?? props.machines[0]?.machine ?? '')
  )
  const [path, setPath] = createSignal('')
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'add-folder' })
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
  const pathId = `add-folder-path-${createUniqueId()}`
  const machineId = `add-folder-machine-${createUniqueId()}`
  const chosen = createMemo(() => props.machines.find((entry) => entry.machine === machine()))

  const run = (action: () => Promise<string | undefined | 'cancelled'>) => {
    if (busy()) return
    holdBusy(true)
    setError(undefined)
    void action().then(
      (failure) => {
        if (failure === 'cancelled') holdBusy(false)
        else land(failure)
      },
      () => land('The folder could not be added.')
    )
  }

  const submitPath = () => {
    const value = path().trim()
    if (value === '') return
    if (where() === 'local') {
      const add = props.addLocalPath
      if (add) run(() => add(value))
      return
    }
    const target = chosen()
    if (target) run(() => props.addRemotePath(target.machine, value))
  }

  return (
    <ModalDialog
      open
      onClose={props.onClose}
      title={
        props.projectName === undefined ? 'Add project' : `Add ${props.projectName} on a machine`
      }
      description="Each project runs on one machine, in one folder there."
    >
      <form
        class="flex min-w-0 flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          submitPath()
        }}
      >
        <Show when={!newProject}>
          <ChoiceGroup<'local' | 'remote'>
            aria-label="Where the folder is"
            value={where()}
            disabled={busy()}
            onChange={(next) => {
              setWhere(next)
              setError(undefined)
            }}
            options={[
              { value: 'local', label: 'This computer' },
              {
                value: 'remote',
                label: 'Another machine',
                disabled: props.machines.length === 0,
              },
            ]}
          />
        </Show>
        <Show when={where() === 'local'}>
          <Show
            when={props.addLocal}
            fallback={
              <div class="flex flex-col gap-2">
                <Label for={pathId}>Path</Label>
                <Input
                  id={pathId}
                  value={path()}
                  placeholder="/Users/me/code/app"
                  maxlength={4096}
                  autofocus
                  onInput={(event) => setPath(event.currentTarget.value)}
                />
              </div>
            }
          >
            {(addLocal) => (
              <Button type="button" disabled={busy()} onClick={() => run(addLocal())}>
                {busy() ? 'Working…' : 'Choose folder…'}
              </Button>
            )}
          </Show>
        </Show>
        <Show when={where() === 'remote'}>
          <div class="flex flex-col gap-2">
            <Label for={machineId}>Machine</Label>
            <NativeSelect
              id={machineId}
              value={machine()}
              disabled={busy()}
              onChange={(event) => setMachine(event.currentTarget.value)}
              options={props.machines.map((entry) => ({
                value: entry.machine,
                label: entry.connected ? entry.title : `${entry.title} (offline)`,
              }))}
            />
          </div>
          <Show when={(chosen()?.roots.length ?? 0) > 0}>
            <div class="flex flex-col gap-2" role="group" aria-label="Approved folders">
              <Text variant="label">Approved folders</Text>
              <For each={chosen()?.roots ?? []}>
                {(root) => (
                  <Button
                    type="button"
                    variant="outline"
                    class="w-full min-w-0"
                    title={root.path}
                    disabled={busy()}
                    onClick={() => run(() => props.addRoot(root.id))}
                  >
                    <span class="max-w-1/2 shrink-0 truncate">{root.label}</span>
                    {'  '}
                    <span class="truncate">{root.path}</span>
                  </Button>
                )}
              </For>
            </div>
          </Show>
          <div class="flex flex-col gap-2">
            <Label for={pathId}>
              <span class="truncate leading-tight">
                Or a path on {chosen()?.title ?? 'the machine'}
              </span>
            </Label>
            {/* The shared path field: typing inside an approved folder lists the folders there;
                any other path is approved on the machine when it is added. One field per machine: it
                keeps the folders it listed. */}
            <Show when={machine()} keyed>
              <PathPicker
                id={pathId}
                value={path()}
                placeholder="/home/me/code/app"
                disabled={busy()}
                onValueChange={setPath}
                inlineList
                {...(props.browseMachine?.(machine())
                  ? { browse: props.browseMachine(machine())! }
                  : {})}
              />
            </Show>
          </div>
        </Show>
        <Show when={where() === 'remote' || !props.addLocal}>
          <Button type="submit" disabled={busy() || path().trim() === ''}>
            {busy() ? 'Working…' : newProject ? 'Add project' : 'Add'}
          </Button>
        </Show>
      </form>
    </ModalDialog>
  )
}
