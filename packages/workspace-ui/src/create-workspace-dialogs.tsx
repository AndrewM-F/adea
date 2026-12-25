import { dismissNotice, notifyError } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Label } from '@adea-ai/ui/components/ui/label'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  describeWorkspaceCreationContext,
  type WorkspaceCreationContext,
} from '@adea-ai/workspace-nav/workspace-nav'
import { createSignal, onCleanup, Show } from 'solid-js'

import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'

/** Closes this dialog only: one closed while its work ran must not close the next one opened. */
function closeWhileOpen(close: () => void) {
  let open = true
  onCleanup(() => {
    open = false
  })
  return () => {
    if (open) close()
  }
}

/**
 * A new workspace needs only a name; its icon and colour are customised from
 * its settings once it exists. The context line states owner, initial audience
 * and placement from existing contracts, so nothing is granted implicitly.
 */
export function CreateWorkspaceDialog(props: {
  busy: boolean
  context?: WorkspaceCreationContext
  onClose: () => void
  onCreate: (name: string) => Promise<void>
  /** Set while nobody is signed in on a desktop: the dialog offers this instead of a form that can only fail. */
  onSignIn?: () => void
  open: boolean
}) {
  const [name, setName] = createSignal('')
  const close = closeWhileOpen(() => props.onClose())
  return (
    <ModalDialog
      modal={false}
      class="max-h-full overflow-y-auto"
      open={props.open}
      onClose={props.onClose}
      title="New workspace"
      description={
        props.onSignIn
          ? 'More workspaces need an ADEA account.'
          : describeWorkspaceCreationContext(props.context)
      }
    >
      <Show
        when={!props.onSignIn}
        fallback={
          <Button
            type="button"
            autofocus
            disabled={props.busy}
            onClick={() => {
              props.onClose()
              props.onSignIn?.()
            }}
          >
            Sign in
          </Button>
        }
      >
        <form
          class="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            const value = name().trim()
            if (value === '' || props.busy) return
            dismissNotice('create-workspace-error')
            void props
              .onCreate(value)
              .then(close)
              .catch(() =>
                notifyError('Workspace could not be created. Try again.', {
                  key: 'create-workspace-error',
                })
              )
          }}
        >
          <div class="flex flex-col gap-2">
            <Label for="new-workspace-name">Workspace name</Label>
            <Input
              id="new-workspace-name"
              name="name"
              required
              maxlength={80}
              autofocus
              value={name()}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </div>
          <Button type="submit" disabled={props.busy || name().trim() === ''}>
            <Show when={props.busy}>
              <Spinner size="inline" label={false} />
            </Show>
            Create workspace
          </Button>
        </form>
      </Show>
    </ModalDialog>
  )
}

export function RenameConversationDialog(props: {
  busy: boolean
  initialTitle: string
  onClose: () => void
  onSave: (title: string) => Promise<void>
  open: boolean
}) {
  const close = closeWhileOpen(() => props.onClose())
  return (
    <ModalDialog
      modal={false}
      class="max-h-full overflow-y-auto"
      open={props.open}
      onClose={props.onClose}
      title="Rename conversation"
      description="Give this conversation a clear, durable title."
    >
      <form
        class="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          const title = String(new FormData(event.currentTarget).get('title') ?? '')
          dismissNotice('rename-conversation-error')
          void props
            .onSave(title)
            .then(close)
            .catch(() =>
              notifyError('Conversation could not be renamed.', {
                key: 'rename-conversation-error',
              })
            )
        }}
      >
        <div class="flex flex-col gap-2">
          <Label for="conversation-title">Conversation name</Label>
          <Input
            id="conversation-title"
            name="title"
            required
            maxlength={120}
            autofocus
            value={props.initialTitle}
          />
        </div>
        <Button type="submit" disabled={props.busy}>
          <Show when={props.busy}>
            <Spinner size="inline" label={false} />
          </Show>
          Save title
        </Button>
      </form>
    </ModalDialog>
  )
}

// The group manage dialog lives with the group audience flow; this module is the one place that loads it.
export { GroupManageDialog } from './group-audience'
