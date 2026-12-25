// Settings › Workspace › General › People, for a workspace that runs on Pi Roam. Roam decides who
// may see and change what; this only draws its answer and drops it the moment access ends.
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type {
  RoamCandidate,
  RoamEveryone,
  RoamInvite,
  RoamPlaceParty,
  RoamPlacePeople,
  RoamRole,
} from '@adea-ai/types/roam/people'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { X } from '@lucide/solid'
import { createMemo, createSignal, For, Show } from 'solid-js'

import { keepFocus, typeOn } from './keep-place'
import { CandidatePicker } from './candidate-picker'
import { GroupDialog } from './group-dialog'
import { ConfirmDialog, type Confirmation, createChange, RoleSelect } from './people-controls'
import {
  followRoam,
  inviteDetail,
  partyDetail,
  partyName,
  type RoamPeopleConnection,
  roleLabel,
} from './people-model'

export function RoamPeopleSettings(props: {
  roam: RoamPeopleConnection
  /** The Roam place; `''` is the one this workspace maps to. */
  place: string
}) {
  const { busy, run, end } = createChange()
  const [asked, setAsked] = createSignal<Confirmation>()
  const [group, setGroup] = createSignal<Readonly<{ id: string; name: string }>>()
  const [addRole, setAddRole] = createSignal<RoamRole>('viewer')
  const [groupName, setGroupName] = createSignal('')

  const people = followRoam<RoamPlacePeople>(() => {
    const { roam, place } = props
    return (handlers) => roam.watch('people.watch', { place }, handlers)
  })
  const place = () => props.place
  const share = () => people.value()?.share ?? undefined
  const candidates = createMemo(() => {
    const listed = new Set(people.value()?.parties.map(({ kind, id }) => `${kind}/${id}`))
    return share()?.candidates.filter(({ kind, id }) => !listed.has(`${kind}/${id}`)) ?? []
  })
  const groups = createMemo(() => share()?.candidates.filter(({ kind }) => kind === 'group') ?? [])
  const persons = createMemo(
    () => share()?.candidates.filter(({ kind }) => kind === 'person') ?? []
  )

  const setRole = (who: RoamPlaceParty | RoamCandidate, role: RoamRole | 'none') => {
    if (who.kind === 'agent') return Promise.resolve(false)
    const party = { kind: who.kind, id: who.id }
    return role === 'viewer' || role === 'none'
      ? end('change the role', () =>
          props.roam.call('people.limitRole', { place: place(), party, role })
        )
      : run('change the role', () =>
          props.roam.call('people.giveRole', { place: place(), party, role })
        )
  }
  const removeParty = (party: RoamPlaceParty) =>
    setAsked({
      title: `Remove ${partyName(party)}?`,
      description:
        party.kind === 'group'
          ? 'Its members lose what the group gave them here, and work they started here is stopped.'
          : 'They’re kept out of here, even with a role from above. Work they started here is stopped.',
      action: 'Remove',
      run: () => void setRole(party, 'none'),
    })
  const limitAccess = () =>
    void end('change who can see this', () =>
      props.roam.call('people.limitAccess', { place: place() })
    )
  const setPrivate = (next: boolean) => {
    if (!next)
      return void run('change who can see this', () =>
        props.roam.call('people.openAccess', { place: place() })
      )
    const leaving = share()?.leaving ?? []
    if (leaving.length === 0) return limitAccess()
    const named = leaving.map(({ name }) => name).filter(Boolean)
    const unnamed = leaving.length - named.length
    setAsked({
      title: 'Limit access to people added here?',
      description: `These lose access, and work they started here is stopped: ${[...named, ...(unnamed ? [`${unnamed} more`] : [])].join(', ')}.`,
      action: 'Limit access',
      run: limitAccess,
    })
  }
  const revoke = (invite: RoamInvite, removePeople: boolean, who: readonly string[]) =>
    setAsked({
      title: removePeople ? 'Revoke and remove its people?' : 'Revoke this link?',
      description: removePeople
        ? `The link stops working. These lose what it gave them, and work they started is stopped: ${who.join(', ')}.`
        : 'The link stops working. People who already joined keep their role.',
      action: removePeople ? 'Revoke and remove' : 'Revoke',
      run: () =>
        void end('revoke the link', () =>
          props.roam.call('people.revokeInvite', {
            place: place(),
            invite: invite.id,
            removePeople,
          })
        ),
    })
  const revokeWithPeople = (invite: RoamInvite) =>
    run('read who joined', async () => {
      const joined = await props.roam.call('people.invitePeople', {
        place: place(),
        invite: invite.id,
      })
      revoke(
        invite,
        joined.length > 0,
        joined.map(({ name }) => name)
      )
    })
  const makeGroup = (form: HTMLElement) => {
    const name = groupName().trim()
    if (!name) return
    void run('create the group', async () => {
      const made = await props.roam.call('people.makeGroup', { place: place(), name })
      setGroupName('')
      typeOn(form)
      setGroup({ id: made.group, name })
    })
  }

  return (
    <Show when={people.state() !== 'off'}>
      <Show
        when={people.value()}
        fallback={
          <Show
            when={people.state() !== 'loading'}
            fallback={
              <SettingsSection title="People" bodyLayout="content">
                <LoadingSkeleton label="Loading people" />
              </SettingsSection>
            }
          >
            <SettingsSection title="People">
              <SettingsRow
                label={
                  people.state() === 'unavailable'
                    ? 'You don’t have access to this list'
                    : 'Couldn’t load people'
                }
              >
                <Button type="button" variant="outline" size="sm" onClick={people.retry}>
                  Try again
                </Button>
              </SettingsRow>
            </SettingsSection>
          </Show>
        }
      >
        {(shown) => (
          <div ref={keepFocus} class="contents">
            <SettingsSection title="People">
              <Show when={shown().share}>
                <SettingsRow
                  label="Only people added here"
                  help="Off: everyone with a role above this can open it too."
                >
                  <Switch
                    checked={shown().place.private}
                    disabled={busy()}
                    onChange={setPrivate}
                    aria-label="Only people added here"
                    children={false}
                  />
                </SettingsRow>
              </Show>
              <For each={shown().parties} keyed={(party) => party.key}>
                {(party) => {
                  const changeable = () =>
                    shown().share !== null && !party().owner && party().kind !== 'agent'
                  return (
                    <SettingsRow
                      label={partyName(party())}
                      detail={partyDetail(party(), shown().self)}
                    >
                      <Show
                        when={changeable()}
                        fallback={
                          <span class="text-sm text-muted-foreground">
                            {roleLabel(party().role)}
                          </span>
                        }
                      >
                        <div class="flex items-center gap-1">
                          <RoleSelect
                            label={`Role for ${partyName(party())}`}
                            value={party().role}
                            disabled={busy()}
                            onChange={(role) => void setRole(party(), role)}
                          />
                          <ActionButton
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            tooltip={`Remove ${partyName(party())}`}
                            aria-label={`Remove ${partyName(party())}`}
                            disabled={busy()}
                            onClick={() => removeParty(party())}
                          >
                            <X aria-hidden="true" />
                          </ActionButton>
                        </div>
                      </Show>
                    </SettingsRow>
                  )
                }}
              </For>
              <Show when={candidates().length > 0}>
                <SettingsRow
                  label="Add someone"
                  help="Anyone who can chat uses the provider keys on this Pi."
                  orientation="vertical"
                >
                  <CandidatePicker
                    label="Add someone"
                    candidates={candidates()}
                    disabled={busy()}
                    onAdd={(who) => setRole(who, addRole())}
                  >
                    <RoleSelect label="Role to give" value={addRole()} onChange={setAddRole} />
                  </CandidatePicker>
                </SettingsRow>
              </Show>
              <Show when={shown().share}>
                <SettingsRow
                  label="Invite someone new"
                  description="Choose Invite to follow in a conversation’s menu. They can only read it."
                />
              </Show>
            </SettingsSection>

            <Show when={shown().share}>
              {(sharing) => (
                <>
                  {/* Links to this place are made in Pi Roam itself: they can only be taken back here. */}
                  <Show when={sharing().invites.length > 0}>
                    <SettingsSection title="Invite links">
                      <For each={sharing().invites} keyed={(invite) => invite.id}>
                        {(invite) => (
                          <SettingsRow
                            label={invite().note || 'Invite link'}
                            description={inviteDetail(invite())}
                          >
                            <div class="flex items-center gap-2">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={busy()}
                                aria-label={`Revoke ${invite().note || 'invite link'}`}
                                onClick={() => revoke(invite(), false, [])}
                              >
                                Revoke
                              </Button>
                              <Show when={invite().used > 0}>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={busy()}
                                  aria-label={`Remove people of ${invite().note || 'invite link'}`}
                                  onClick={() => void revokeWithPeople(invite())}
                                >
                                  Remove people
                                </Button>
                              </Show>
                            </div>
                          </SettingsRow>
                        )}
                      </For>
                    </SettingsSection>
                  </Show>

                  <SettingsSection title="Groups" help="Give several people a role at once.">
                    <For each={groups()} keyed={(candidate) => candidate.id}>
                      {(candidate) => (
                        <SettingsRow
                          label={candidate().name}
                          {...(candidate().members === undefined
                            ? {}
                            : {
                                detail:
                                  candidate().members === 1
                                    ? '1 person'
                                    : `${candidate().members} people`,
                              })}
                        >
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={`Manage ${candidate().name}`}
                            onClick={() => setGroup(candidate())}
                          >
                            Manage
                          </Button>
                        </SettingsRow>
                      )}
                    </For>
                    <SettingsRow label="New group">
                      <form
                        class="flex items-center gap-2"
                        onSubmit={(event) => {
                          event.preventDefault()
                          makeGroup(event.currentTarget)
                        }}
                      >
                        <Input
                          class="min-w-0 flex-1"
                          aria-label="Name of the new group"
                          maxlength={200}
                          value={groupName()}
                          onInput={(event) => setGroupName(event.currentTarget.value)}
                        />
                        <Button
                          type="submit"
                          variant="secondary"
                          size="sm"
                          disabled={busy() || !groupName().trim()}
                        >
                          Create
                        </Button>
                      </form>
                    </SettingsRow>
                  </SettingsSection>
                </>
              )}
            </Show>

            <Show when={shown().share && group()}>
              {(open) => (
                <GroupDialog
                  roam={props.roam}
                  place={place()}
                  group={open()}
                  people={persons()}
                  onConfirm={setAsked}
                  onClose={() => setGroup(undefined)}
                />
              )}
            </Show>
          </div>
        )}
      </Show>
      <RoamEveryoneSection roam={props.roam} onConfirm={setAsked} />
      <ConfirmDialog asked={asked()} onClose={() => setAsked(undefined)} />
    </Show>
  )
}

/** Everyone on this Pi, for its owner. Anyone else gets no answer, and nothing is drawn. */
function RoamEveryoneSection(props: {
  roam: RoamPeopleConnection
  onConfirm(asked: Confirmation): void
}) {
  const { busy, end } = createChange()
  const everyone = followRoam<RoamEveryone>(() => {
    const { roam } = props
    return (handlers) => roam.watch('people.everyone', {}, handlers)
  })
  return (
    <Show when={everyone.value()}>
      {(shown) => (
        <SettingsSection
          ref={keepFocus}
          title="Everyone on this Pi"
          help="Signing someone out ends their sessions on every device. They keep their roles."
        >
          <For each={shown().people} keyed={(person) => person.id}>
            {(person) => (
              <SettingsRow
                label={person().name}
                detail={
                  person().owner
                    ? 'Owner'
                    : person().roles === 1
                      ? 'Role in 1 place'
                      : `Roles in ${person().roles} places`
                }
              >
                <Show when={!person().owner}>
                  <div class="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy()}
                      aria-label={`Sign out ${person().name}`}
                      onClick={() =>
                        props.onConfirm({
                          title: `Sign ${person().name} out?`,
                          description:
                            'Work they started is stopped. They can’t come back without a new invite link.',
                          action: 'Sign out',
                          run: () =>
                            void end('sign them out', () =>
                              props.roam.call('people.signOut', { person: person().id })
                            ),
                        })
                      }
                    >
                      Sign out
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy()}
                      aria-label={`Remove ${person().name}`}
                      onClick={() =>
                        props.onConfirm({
                          title: `Remove ${person().name} from this Pi?`,
                          description:
                            'Their roles, group memberships and invite links go too, and work they started is stopped.',
                          action: 'Remove',
                          run: () =>
                            void end('remove them', () =>
                              props.roam.call('people.remove', { person: person().id })
                            ),
                        })
                      }
                    >
                      Remove
                    </Button>
                  </div>
                </Show>
              </SettingsRow>
            )}
          </For>
        </SettingsSection>
      )}
    </Show>
  )
}
