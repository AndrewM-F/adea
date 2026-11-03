import '../../src/start/globals.css'
import type { DevCommand, DevReply } from '@adea-ai/types/dev-runtime'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Show, Suspense, createSignal, lazy } from 'solid-js'
import { render } from 'solid-js/web'

// The Dev sidebar's dialogs over content as long as a real project produces: a
// worktree delete that names dozens of cleanup steps, and project settings
// with its identity, directory, defaults and actions. Window-fit flow tests
// open each and assert the dialog stays inside the window.
const dialogs = () => import('../../../../packages/dev-view/src/sidebar/dev-nav-dialogs')
const DevConfirmDialog = lazy(() => dialogs().then((m) => ({ default: m.DevConfirmDialog })))
const DevProjectSettingsDialog = lazy(() =>
  dialogs().then((m) => ({ default: m.DevProjectSettingsDialog }))
)
const DevNameDialog = lazy(() => dialogs().then((m) => ({ default: m.DevNameDialog })))

const scope = { accountId: 'account', workspaceId: 'workspace', runtimeNodeId: 'node' }
const steps = Array.from(
  { length: 40 },
  (_, index) => `Stop the process started by terminal ${index + 1} and remove its worktree folder`
)
const consequences = Array.from(
  { length: 12 },
  (_, index) => `The unpushed branch feature/very-long-branch-name-${index + 1} is deleted`
)

// The runtime is unreachable here, as before a host connects: settings still opens.
const execute = async (command: DevCommand): Promise<DevReply> => ({
  schemaVersion: 1,
  operation: command.operation,
  requestId: command.requestId,
  ok: false,
  error: { code: 'unavailable', retryable: true, message: 'The runtime is unavailable.' },
})

function Harness() {
  const [open, setOpen] = createSignal<'confirm' | 'settings' | 'name' | 'unsized' | undefined>()
  const [actions, setActions] = createSignal<string[]>([])
  const close = () => setOpen(undefined)
  return (
    <>
      <Button type="button" onClick={() => setOpen('confirm')}>
        Delete worktree
      </Button>
      <Button type="button" onClick={() => setOpen('settings')}>
        Project settings
      </Button>
      <Button type="button" onClick={() => setOpen('name')}>
        Rename
      </Button>
      <Button type="button" onClick={() => setOpen('unsized')}>
        Unsized dialog
      </Button>
      <Suspense fallback={null}>
        <Show when={open() === 'unsized'}>
          {/* A shared dialog whose author set no height: the host keeps it in the window. */}
          <ModalDialog open onClose={close} title="Unsized dialog">
            <div class="flex flex-col gap-2">
              {Array.from({ length: 60 }, (_, index) => (
                <p>Line {index + 1} of a body nobody sized.</p>
              ))}
              <Button type="button" onClick={close}>
                Done
              </Button>
            </div>
          </ModalDialog>
        </Show>
        <Show when={open() === 'confirm'}>
          <DevConfirmDialog
            title="Delete this worktree?"
            description="Adea removes the worktree and everything it started. This cannot be undone."
            steps={steps}
            consequences={consequences}
            confirmLabel="Delete worktree"
            destructive
            onConfirm={async () => {
              setActions((current) => [...current, 'confirmed'])
              return undefined
            }}
            onClose={close}
          />
        </Show>
        <Show when={open() === 'settings'}>
          <DevProjectSettingsDialog
            scope={scope}
            execute={execute}
            projectId="0d9e4f1a-1111-4000-8000-00000000c10d"
            identity={{ name: 'Fixture project', iconKey: 'folder', accent: null }}
            directory="/Users/fixture/Developer/a-deeply/nested/path/to/the/fixture-project"
            bound={false}
            actions={[
              { id: 'share', label: 'Share…' },
              { id: 'archive', label: 'Archive', separatorBefore: true },
              { id: 'delete', label: 'Delete project…', destructive: true },
            ]}
            onAction={(id) => setActions((current) => [...current, id])}
            onSaveIdentity={async () => undefined}
            onChangeDirectory={() => {}}
            onClose={close}
          />
        </Show>
        <Show when={open() === 'name'}>
          <DevNameDialog
            title="Rename project"
            description="Names are shared with everyone in the workspace."
            label="Project name"
            confirmLabel="Rename"
            onSubmit={async () => undefined}
            onClose={close}
          />
        </Show>
      </Suspense>
      <output data-testid="actions">{JSON.stringify(actions())}</output>
      <output data-testid="ready">ready</output>
    </>
  )
}

render(() => <Harness />, document.getElementById('harness-root')!)
