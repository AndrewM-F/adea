import '@adea-ai/app-ui/dev-view.css'

/*
 * Add folder (adea#316): a project gains a folder on this computer or on another machine. This
 * computer opens the folder picker; another machine lists the folders already approved there that
 * no project has, or takes a path to approve. Loaded on first use; the runtime calls arrive as
 * callbacks.
 */
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { For, Show, createMemo, createSignal, createUniqueId, untrack } from 'solid-js'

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
  projectName: string
  machines: readonly AddFolderMachine[]
  /** Picks a folder on this computer and adds it; resolves `cancelled` when none was picked. */
  addLocal?: () => Promise<string | undefined | 'cancelled'>
  /** Adds a path on this computer, where there is no folder picker. */
  addLocalPath?: (path: string) => Outcome
  addRoot: (rootId: string) => Outcome
  addRemotePath: (machine: string, path: string) => Outcome
  onClose: () => void
}) {
  const [where, setWhere] = createSignal<'local' | 'remote'>('local')
  const [machine, setMachine] = createSignal(untrack(() => props.machines[0]?.machine ?? ''))
  const [path, setPath] = createSignal('')
  const [error, setError] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const pathId = `add-folder-path-${createUniqueId()}`
  const machineId = `add-folder-machine-${createUniqueId()}`
  const chosen = createMemo(() => props.machines.find((entry) => entry.machine === machine()))

  const run = (action: () => Promise<string | undefined | 'cancelled'>) => {
    if (busy()) return
    setBusy(true)
    setError(undefined)
    void action().then(
      (failure) => {
        setBusy(false)
        if (failure === 'cancelled') return
        if (failure) setError(failure)
        else props.onClose()
      },
      () => {
        setBusy(false)
        setError('The folder could not be added.')
      }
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
      title={`Add folder to ${props.projectName}`}
      description="Pick where the folder is."
    >
      <form
        class="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          submitPath()
        }}
      >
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
                    disabled={busy()}
                    onClick={() => run(() => props.addRoot(root.id))}
                  >
                    {`${root.label}  ${root.path}`}
                  </Button>
                )}
              </For>
            </div>
          </Show>
          <div class="flex flex-col gap-2">
            <Label for={pathId}>Or a path on {chosen()?.title ?? 'the machine'}</Label>
            <Input
              id={pathId}
              value={path()}
              placeholder="/home/me/code/app"
              maxlength={4096}
              onInput={(event) => setPath(event.currentTarget.value)}
            />
          </div>
        </Show>
        <Show when={error()}>
          {(message) => (
            <Alert variant="destructive">
              <AlertDescription>{message()}</AlertDescription>
            </Alert>
          )}
        </Show>
        <Show when={where() === 'remote' || !props.addLocal}>
          <Button type="submit" disabled={busy() || path().trim() === ''}>
            {busy() ? 'Working…' : 'Add folder'}
          </Button>
        </Show>
      </form>
    </ModalDialog>
  )
}
