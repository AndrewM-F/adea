// Invite someone to follow one Pi Roam conversation. Roam refuses a guest everything but reading it,
// so this says what they still see there. Links to a few chosen messages are a separate feature of
// Adea's own conversations (guest-share-dialog.tsx).
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type { RoamInvite, RoamInviteLink, RoamPlacePeople } from '@adea-ai/types/roam/people'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, For, Show } from 'solid-js'

import { ConfirmDialog, type Confirmation, createChange } from './people-controls'
import { followRoam, inviteDetail, type RoamPeopleConnection } from './people-model'

const SEEN = [
  'The whole conversation, also what was said before they joined.',
  'Everything the agent prints from your files, and the commands it runs.',
  'The instructions the agent works with, and what the conversation costs.',
  'The folder path, the titles of terminals and the names of people here.',
] as const

async function copy(url: string) {
  try {
    await navigator.clipboard.writeText(url)
    toast.success('Invite link copied', { description: 'Send it to one person. It works once.' })
  } catch {
    toast.error('The link could not be copied.', { persistent: false })
  }
}

export function InviteGuestDialog(props: {
  roam: RoamPeopleConnection
  session: Readonly<{ id: string; name: string }>
  onClose(): void
}) {
  const { busy, run, end } = createChange()
  const [note, setNote] = createSignal('')
  const [made, setMade] = createSignal<RoamInviteLink & Readonly<{ invite: string }>>()
  const [asked, setAsked] = createSignal<Confirmation>()
  const place = () => props.session.id
  const people = followRoam<RoamPlacePeople>(() => {
    const { roam, session } = props
    const input = { place: session.id }
    return (handlers) => roam.watch('people.watch', input, handlers)
  })
  const share = () => people.value()?.share ?? undefined

  const create = () =>
    run('make the link', async () => {
      const name = note().trim()
      setMade(
        await props.roam.call('people.invite', { place: place(), ...(name ? { note: name } : {}) })
      )
      setNote('')
    })
  const copyAgain = (invite: RoamInvite) =>
    run('read the link', async () => {
      const link = await props.roam.call('people.inviteLink', {
        place: place(),
        invite: invite.id,
      })
      if (link) await copy(link.url)
      else toast.error('This link has expired. Make a new one.', { persistent: false })
    })
  const takeBack = (invite: RoamInvite) => {
    const used = invite.used > 0
    setAsked({
      title: used ? 'Remove this guest?' : 'Revoke this link?',
      description: used
        ? 'They lose the conversation at once. What they already read or copied stays with them.'
        : 'The link stops working.',
      action: used ? 'Remove' : 'Revoke',
      run: () =>
        void end(used ? 'remove the guest' : 'revoke the link', () =>
          props.roam.call('people.revokeInvite', {
            place: place(),
            invite: invite.id,
            removePeople: used,
          })
        ).then((done) => {
          if (done && made()?.invite === invite.id) setMade(undefined)
        }),
    })
  }

  return (
    <>
      <ModalDialog
        open
        size="fit"
        onClose={props.onClose}
        title="Invite someone to follow"
        description="They read this conversation live. They can’t send messages, open files or use terminals."
        footer={
          <div class="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={props.onClose}>
              Close
            </Button>
            <Show
              when={made()}
              fallback={
                <Button
                  type="button"
                  disabled={busy() || share() === undefined}
                  onClick={() => void create()}
                >
                  Create link
                </Button>
              }
            >
              {(link) => (
                <Button type="button" onClick={() => void copy(link().url)}>
                  Copy link
                </Button>
              )}
            </Show>
          </div>
        }
      >
        <div class="flex flex-col gap-4 text-sm">
          <div class="flex flex-col gap-2">
            <Text variant="label">What they still see</Text>
            <ul class="m-0 flex list-disc flex-col gap-1 pl-5 text-muted-foreground">
              <For each={SEEN}>{(line) => <li>{line}</li>}</For>
            </ul>
          </div>
          <Text tone="muted">
            To let someone chat, give them a role in Settings instead. The agent then reads files
            for them and runs on your provider keys.
          </Text>
          <Show
            when={made()}
            fallback={
              <FormField label="Who it’s for (optional)">
                <Input
                  name="roam-invite-note"
                  maxlength={200}
                  value={note()}
                  onInput={(event) => setNote(event.currentTarget.value)}
                />
              </FormField>
            }
          >
            {(link) => (
              <div class="flex flex-col gap-2">
                <Input readonly aria-label="Invite link" value={link().url} />
                <Text tone="muted">
                  {link().reach === 'this-computer'
                    ? 'It works once, for 7 days, and opens on this computer only: Pi Roam has no address other computers can reach.'
                    : 'It works once, for 7 days.'}
                </Text>
              </div>
            )}
          </Show>
          <Show
            when={people.value()}
            fallback={
              <Show
                when={people.state() === 'loading'}
                fallback={
                  <div class="flex items-center justify-between gap-3">
                    <Text tone="muted">
                      {people.state() === 'failed'
                        ? 'Couldn’t load the invite links.'
                        : 'You don’t have access to the invite links.'}
                    </Text>
                    <Button type="button" variant="outline" size="sm" onClick={people.retry}>
                      Try again
                    </Button>
                  </div>
                }
              >
                <LoadingSkeleton label="Loading invite links" count={1} />
              </Show>
            }
          >
            <Show when={share()?.invites.length}>
              <div class="flex flex-col gap-2">
                <Text variant="label">Invite links</Text>
                <ul class="m-0 flex list-none flex-col gap-2 p-0">
                  <For each={share()?.invites} keyed={(invite) => invite.id}>
                    {(invite) => (
                      <li class="flex min-w-0 items-center gap-2">
                        <span class="flex min-w-0 flex-1 flex-col">
                          <span class="truncate" title={invite().note || undefined}>
                            {invite().note || 'Invite link'}
                          </span>
                          <Text variant="caption" tone="muted">
                            {inviteDetail(invite())}
                          </Text>
                        </span>
                        <Show when={invite().used === 0}>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy()}
                            aria-label={`Copy ${invite().note || 'invite link'}`}
                            onClick={() => void copyAgain(invite())}
                          >
                            Copy
                          </Button>
                        </Show>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy()}
                          aria-label={`${invite().used > 0 ? 'Remove' : 'Revoke'} ${invite().note || 'invite link'}`}
                          onClick={() => takeBack(invite())}
                        >
                          {invite().used > 0 ? 'Remove' : 'Revoke'}
                        </Button>
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </Show>
          </Show>
        </div>
      </ModalDialog>
      <ConfirmDialog asked={asked()} onClose={() => setAsked(undefined)} />
    </>
  )
}
