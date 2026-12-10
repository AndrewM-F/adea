import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Label } from '@adea-ai/ui/components/ui/label'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  describeWorkspaceCreationContext,
  type WorkspaceCreationContext,
} from '@adea-ai/workspace-nav/workspace-nav'
import { createSignal, Show } from 'solid-js'

import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'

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
  open: boolean
}) {
  const [name, setName] = createSignal('')
  const [error, setError] = createSignal<string | null>(null)
  return (
    <ModalDialog
      modal={false}
      class="max-h-full overflow-y-auto"
      open={props.open}
      onClose={props.onClose}
      title="New workspace"
      description={describeWorkspaceCreationContext(props.context)}
    >
      <form
        class="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          const value = name().trim()
          if (value === '' || props.busy) return
          setError(null)
          void props
            .onCreate(value)
            .then(() => props.onClose())
            .catch(() => setError('Workspace could not be created. Try again.'))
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
        <Show when={error()}>
          {(message) => (
            <Alert variant="destructive">
              <AlertDescription>{message()}</AlertDescription>
            </Alert>
          )}
        </Show>
        <Button type="submit" disabled={props.busy || name().trim() === ''}>
          <Show when={props.busy}>
            <Spinner size="inline" label={false} />
          </Show>
          Create workspace
        </Button>
      </form>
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
  const [error, setError] = createSignal<string | null>(null)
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
          setError(null)
          void props
            .onSave(title)
            .then(() => props.onClose())
            .catch(() => setError('Conversation could not be renamed.'))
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
        <Show when={error()}>
          {(message) => (
            <Alert variant="destructive">
              <AlertDescription>{message()}</AlertDescription>
            </Alert>
          )}
        </Show>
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
