import type { RoamCandidate, RoamGroupMembers } from '@adea-ai/types/roam/people'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { X } from '@lucide/solid'
import { createSignal, For, Show } from 'solid-js'

import { CandidatePicker } from './candidate-picker'
import { createChange, type Confirmation } from './people-controls'
import { followRoam, type RoamPeopleConnection } from './people-model'

/** One group: who is in it, its name, and removing it. */
export function GroupDialog(props: {
  roam: RoamPeopleConnection
  place: string
  group: Readonly<{ id: string; name: string }>
  people: readonly RoamCandidate[]
  onConfirm(asked: Confirmation): void
  onClose(): void
}) {
  const { busy, run, end } = createChange()
  const [name, setName] = createSignal<string>()
  const at = () => ({ place: props.place, group: props.group.id })
  const group = followRoam<RoamGroupMembers>(() => {
    const { roam } = props
    const input = at()
    return (handlers) => roam.watch('people.group', input, handlers)
  })
  const outside = () => {
    const inside = new Set(group.value()?.members.map(({ id }) => id))
    return props.people.filter(({ id }) => !inside.has(id))
  }
  const rename = () => {
    const next = name()?.trim()
    if (!next || next === group.value()?.name) return
    void run('rename the group', () =>
      props.roam.call('people.renameGroup', { ...at(), name: next })
    ).then((saved) => {
      if (saved) setName(undefined)
    })
  }
  const remove = () =>
    props.onConfirm({
      title: `Delete ${group.value()?.name ?? props.group.name}?`,
      description:
        'Its members lose every role they had only through this group, and work they started is stopped.',
      action: 'Delete group',
      run: () =>
        void end('delete the group', () => props.roam.call('people.removeGroup', at())).then(
          (done) => {
            if (done) props.onClose()
          }
        ),
    })

  return (
    <ModalDialog
      open
      onClose={props.onClose}
      title={group.value()?.name ?? props.group.name}
      description="A role given to this group applies to everyone in it."
    >
      <Show
        when={group.value()}
        fallback={
          <Show
            when={group.state() === 'loading'}
            fallback={
              <p class="text-sm text-muted-foreground" role="status">
                This group isn’t available to you anymore.
              </p>
            }
          >
            <LoadingSkeleton label="Loading group" count={2} />
          </Show>
        }
      >
        {(shown) => (
          <div class="flex flex-col gap-4">
            <Show when={shown().canChange}>
              <form
                class="flex items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  rename()
                }}
              >
                <Input
                  class="min-w-0 flex-1"
                  aria-label="Group name"
                  maxlength={200}
                  value={name() ?? shown().name}
                  onInput={(event) => setName(event.currentTarget.value)}
                />
                <Button type="submit" variant="secondary" disabled={busy() || !name()?.trim()}>
                  Rename
                </Button>
              </form>
            </Show>
            <Show
              when={shown().members.length > 0}
              fallback={<p class="text-sm text-muted-foreground">No one is in this group yet.</p>}
            >
              <ul class="flex flex-col gap-2" aria-label="Group members">
                <For each={shown().members} keyed={(member) => member.id}>
                  {(member) => (
                    <li class="flex min-w-0 items-center gap-2">
                      <span class="min-w-0 flex-1 truncate text-sm" title={member().name}>
                        {member().name}
                      </span>
                      <Show when={shown().canChange && member().removable}>
                        <ActionButton
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          tooltip={`Remove ${member().name} from this group`}
                          aria-label={`Remove ${member().name}`}
                          disabled={busy()}
                          onClick={() =>
                            void end('remove them', () =>
                              props.roam.call('people.removeMember', {
                                ...at(),
                                person: member().id,
                              })
                            )
                          }
                        >
                          <X aria-hidden="true" />
                        </ActionButton>
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={shown().canChange}>
              <Show when={outside().length > 0}>
                <CandidatePicker
                  label="Add someone to this group"
                  candidates={outside()}
                  disabled={busy()}
                  onAdd={(who) =>
                    run('add them', () =>
                      props.roam.call('people.addMember', { ...at(), person: who.id })
                    )
                  }
                />
              </Show>
              <Button
                type="button"
                variant="destructive"
                class="self-start"
                disabled={busy()}
                onClick={remove}
              >
                Delete group
              </Button>
            </Show>
          </div>
        )}
      </Show>
    </ModalDialog>
  )
}
