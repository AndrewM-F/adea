import { createSignal, Show } from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@adea-ai/ui/components/ui/empty'
import { LayoutGrid } from '@lucide/solid'

import {
  describeWorkspaceCreationContext,
  type WorkspaceCreationContext,
} from '@adea-ai/workspace-nav/workspace-nav'

export function WorkspaceEmpty(props: {
  onCreate(name: string): Promise<void>
  /** Owner/placement facts when the host knows them; unknown labels render honestly. */
  creationContext?: WorkspaceCreationContext
}) {
  const [name, setName] = createSignal('')
  const [pending, setPending] = createSignal(false)
  const [error, setError] = createSignal('')
  const create = async () => {
    if (!name().trim() || name().trim().length > 80 || pending()) return
    setPending(true)
    setError('')
    try {
      await props.onCreate(name().trim())
    } catch {
      setError('Workspace could not be created. Try again.')
    } finally {
      setPending(false)
    }
  }
  // The shared empty state, like every other empty view: glyph, title, detail, then the form.
  return (
    <section class="flex min-h-screen" aria-label="No workspaces">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <LayoutGrid aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle role="heading" aria-level={1}>
            No workspaces yet
          </EmptyTitle>
          <EmptyDescription>
            Create a workspace to start fresh.{' '}
            {describeWorkspaceCreationContext(props.creationContext)}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <form
            class="flex w-full flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void create()
            }}
          >
            <Label for="empty-new-workspace">New workspace name</Label>
            <Input
              id="empty-new-workspace"
              value={name()}
              disabled={pending()}
              maxlength={80}
              onInput={(event) => setName(event.currentTarget.value)}
            />
            <Show when={error()}>
              <p role="alert" class="text-sm text-destructive">
                {error()}
              </p>
            </Show>
            <Button type="submit" disabled={pending() || !name().trim()}>
              <Show when={pending()}>
                <Spinner size="inline" label={false} />
              </Show>
              Create workspace
            </Button>
          </form>
        </EmptyContent>
      </Empty>
    </section>
  )
}
