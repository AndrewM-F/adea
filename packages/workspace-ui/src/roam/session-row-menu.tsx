/* What a machine-local conversation's menu does: rename, invite, archive and delete. */
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { toast } from '@adea-ai/ui/components/ui/toast'
import {
  createEffect,
  createSignal,
  For,
  Loading,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import { keepFocus } from './keep-place'
import type { RoamAgentOps } from './areas'
import type { RoamPeopleConnection } from './people-model'
import type { RoamRowAction } from './session-rows'
import { roamFailure, roamReadFailure } from './session-words'

const RenameConversationDialog = lazy(
  () =>
    import('../create-workspace-dialogs').then((module) => ({
      default: module.RenameConversationDialog,
    })),
  { dismiss: (props) => props.onClose() }
)

const InviteGuestDialog = lazy(
  () => import('./invite-guest-dialog').then((module) => ({ default: module.InviteGuestDialog })),
  { dismiss: (props) => props.onClose() }
)

/** How long a deleted session can be brought back from its toast. */
const DELETE_UNDO_MS = 6_000

type Roam = RoamConnection<RoamAgentOps>
type Named = Readonly<{ id: string; name: string }>

const failed = (error: unknown, doing: string) =>
  notifyError(roamFailure(error, doing), { key: 'roam-session-action' })

/** Lives as long as its toast does: a toast closed by hand without Undo sends the delete at once. */
function UndoButton(props: { onUndo: () => void; onGone: () => void }) {
  onCleanup(() => props.onGone())
  return (
    <Button type="button" size="sm" variant="outline" onClick={() => props.onUndo()}>
      Undo
    </Button>
  )
}

/**
 * Deletes a session when the time to undo it ended, by a timer of its own: a toast can stay for
 * longer, for example under the pointer. `onHidden` hides or shows its row meanwhile.
 */
export function deleteRoamSession(
  roam: Roam,
  session: Named,
  onHidden: (hidden: boolean) => void
): void {
  let settled = false
  const settle = (work: () => void) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    window.removeEventListener('pagehide', remove)
    work()
  }
  const remove = () =>
    settle(() => {
      roam.call('sessions.remove', { session: session.id }).catch((error: unknown) => {
        onHidden(false)
        failed(error, `delete ${session.name}`)
      })
    })
  const timer = setTimeout(() => {
    remove()
    toast.dismiss(shown)
  }, DELETE_UNDO_MS)
  window.addEventListener('pagehide', remove)
  onHidden(true)
  const shown = toast.show({
    title: `${session.name} deleted`,
    action: () => (
      <UndoButton
        onUndo={() => {
          settle(() => onHidden(false))
          toast.dismiss(shown)
        }}
        // A cleanup may not write what is drawn, so the work starts a moment later.
        onGone={() => queueMicrotask(remove)}
      />
    ),
    duration: DELETE_UNDO_MS,
  })
}

/** Stops the session's runs first, which can take a few seconds: its row goes at once. */
async function archiveRoamSession(roam: Roam, session: Named, onHidden: (hidden: boolean) => void) {
  onHidden(true)
  try {
    await roam.call('sessions.archive', { session: session.id })
    notifySuccess(`${session.name} archived`, { key: 'roam-session-action' })
  } catch (error) {
    onHidden(false)
    failed(error, `archive ${session.name}`)
  }
}

/** Does what was chosen in a conversation's menu. Mounted for one choice, until `onDone`. */
export function RoamRowActionRunner(props: {
  roam: Roam
  action: RoamRowAction
  onHidden: (session: string, hidden: boolean) => void
  onDone: () => void
}) {
  // One choice per mount, and the work goes on after it.
  const { roam, action, onHidden, onDone } = untrack(() => ({ ...props }))
  const { id, session } = action
  const hide = (hidden: boolean) => onHidden(session.id, hidden)
  onSettled(() => {
    if (id === 'archive') void archiveRoamSession(roam, session, hide)
    else if (id === 'delete') deleteRoamSession(roam, session, hide)
    else return
    onDone()
  })
  return (
    <>
      <Show when={id === 'rename'}>
        <Loading fallback={null}>
          <RenameConversationDialog
            open
            busy={false}
            initialTitle={session.name}
            onClose={onDone}
            onSave={async (name) => {
              await roam.call('sessions.rename', { session: session.id, name })
            }}
          />
        </Loading>
      </Show>
      <Show when={id === 'invite'}>
        <Loading fallback={null}>
          <InviteGuestDialog
            roam={roam as unknown as RoamPeopleConnection}
            session={session}
            onClose={onDone}
          />
        </Loading>
      </Show>
    </>
  )
}

/** The archived sessions, to restore or delete. Opening one is not offered: reading it would let
 * work left in it go on. */
export function RoamArchivedDialog(props: { roam: Roam; onClose: () => void }) {
  const [rows, setRows] = createSignal<readonly Named[]>()
  const [failure, setFailure] = createSignal<string>()
  const [busy, setBusy] = createSignal<string>()
  const drop = (id: string) => setRows((all) => all?.filter((row) => row.id !== id))
  createEffect(
    () => props.roam,
    (roam) => {
      let current = true
      roam.call('sessions.archived', {}).then(
        ({ sessions }) => {
          if (current) setRows(sessions.toSorted((a, b) => b.archivedAt - a.archivedAt))
        },
        (error: unknown) => {
          if (current) setFailure(roamReadFailure(error, 'read the archived conversations'))
        }
      )
      return () => {
        current = false
      }
    }
  )
  const restore = async (row: Named) => {
    setBusy(row.id)
    try {
      await props.roam.call('sessions.restore', { session: row.id })
      drop(row.id)
    } catch (error) {
      failed(error, `restore ${row.name}`)
    } finally {
      setBusy(undefined)
    }
  }
  return (
    <ModalDialog
      open
      size="fit"
      onClose={props.onClose}
      title="Archived conversations"
      description="Restore one to open it again."
    >
      <div ref={keepFocus}>
        <Show
          when={rows()}
          fallback={
            <p role="status" class="m-0 text-sm text-muted-foreground">
              {failure() ?? 'Loading'}
            </p>
          }
        >
          {(all) => (
            <Show
              when={all().length > 0}
              fallback={<p class="m-0 text-sm text-muted-foreground">Nothing is archived.</p>}
            >
              <ul class="m-0 flex list-none flex-col gap-1 p-0">
                <For each={all()} keyed={(row) => row.id}>
                  {(row) => (
                    <li class="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
                      <span class="min-w-0 flex-1 basis-24 truncate text-sm" title={row().name}>
                        {row().name}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy() !== undefined}
                        aria-label={`Restore ${row().name}`}
                        onClick={() => void restore(row())}
                      >
                        Restore
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy() !== undefined}
                        aria-label={`Delete ${row().name}`}
                        onClick={() => {
                          const kept = row()
                          deleteRoamSession(props.roam, kept, (hidden) =>
                            hidden ? drop(kept.id) : setRows((now) => now && [kept, ...now])
                          )
                        }}
                      >
                        Delete
                      </Button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          )}
        </Show>
      </div>
    </ModalDialog>
  )
}
