import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  settledData,
  useCreateWorkspaceInvitationMutation,
  useProjectMembersQuery,
  useRemoveProjectMemberMutation,
  useRevokeWorkspaceInvitationMutation,
  useSetProjectMemberMutation,
  useSetProjectVisibilityMutation,
  useWorkspaceInvitationsQuery,
  useWorkspaceMembersQuery,
} from '@adea-ai/data'
import type {
  ProjectMemberRole,
  ProjectSummary,
  ProjectVisibility,
  WorkspaceInvitationRole,
  WorkspaceInvitationSummary,
} from '@adea-ai/types'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Combobox,
  ComboboxContent,
  ComboboxControl,
  ComboboxInput,
  ComboboxItem,
} from '@adea-ai/ui/components/ui/combobox'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { X } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'

import {
  canManageSharing,
  invitationDetail,
  memberLabel,
  pendingInvitations,
  shareCandidates,
} from './project-share-model'

const PROJECT_ROLE_OPTIONS = [
  { label: 'Can edit', value: 'editor' },
  { label: 'Can view', value: 'viewer' },
] as const

const INVITATION_ROLE_OPTIONS = [
  { label: 'Member', value: 'member' },
  { label: 'Admin', value: 'admin' },
] as const

export type ProjectShareDialogProps = Readonly<{
  client: AgentHqApiClient
  /** The signed-in user, to decide whether they may change sharing. */
  currentUserId?: string
  onClose: () => void
  open: boolean
  project: ProjectSummary
  workspaceId: string
}>

/**
 * Share a project (ADR 0012): who can see it, who is on it with which role,
 * and invitations into the workspace. Workspace owners and admins change
 * sharing; everyone else who can see the project gets a read-only view.
 * Invitations produce a copyable link — no email is sent — and stay listed as
 * pending until accepted, so an owner or admin can revoke one before it is used.
 */
export function ProjectShareDialog(props: ProjectShareDialogProps) {
  const workspaceId = () => props.workspaceId
  const projectId = () => props.project.id
  const workspaceMembers = useWorkspaceMembersQuery(props.client, workspaceId)
  const projectMembers = useProjectMembersQuery(props.client, workspaceId, projectId)
  const setVisibility = useSetProjectVisibilityMutation(props.client, workspaceId, projectId)
  const setMember = useSetProjectMemberMutation(props.client, workspaceId, projectId)
  const removeMember = useRemoveProjectMemberMutation(props.client, workspaceId, projectId)
  const createInvitation = useCreateWorkspaceInvitationMutation(props.client, workspaceId)
  const revokeInvitation = useRevokeWorkspaceInvitationMutation(props.client, workspaceId)

  // Seeded from the project once; the dialog's own pick then leads until the save answers.
  const [visibility, setVisibilityValue] = createSignal<ProjectVisibility>(
    untrack(() => props.project.visibility)
  )
  const [candidate, setCandidate] = createSignal('')
  const [candidateRole, setCandidateRole] = createSignal<ProjectMemberRole>('editor')
  const [inviteEmail, setInviteEmail] = createSignal('')
  const [inviteRole, setInviteRole] = createSignal<WorkspaceInvitationRole>('member')
  const [inviteLink, setInviteLink] = createSignal<string | null>(null)
  const [copied, setCopied] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  createNoticeToast(() => props.open && error(), { key: 'project-share-error' })

  const members = () => settledData(workspaceMembers)?.members ?? []
  const listed = () => settledData(projectMembers)?.members ?? []
  const canManage = createMemo(() => canManageSharing(members(), props.currentUserId))
  // Only owners and admins may list invitations; the server enforces the same rule.
  const invitations = useWorkspaceInvitationsQuery(props.client, workspaceId, canManage)
  const pending = createMemo(() => pendingInvitations(settledData(invitations)?.invitations ?? []))
  const candidates = createMemo(() => shareCandidates(members(), listed()))

  // A change disables the control that made it, or removes its row. Once it is saved focus goes
  // back to that control, or to its section's heading, unless the person moved on.
  let changed: { control: Element | null; section: string } | undefined
  createEffect(
    () =>
      setVisibility.isPending ||
      setMember.isPending ||
      removeMember.isPending ||
      createInvitation.isPending ||
      revokeInvitation.isPending,
    (saving) => {
      if (saving || !changed) return
      const { control, section } = changed
      changed = undefined
      const active = document.activeElement
      const fell = !active || active === document.body || active.matches('[role="dialog"]')
      if (!fell) return
      if (control instanceof HTMLElement && control.isConnected) control.focus()
      if (document.activeElement !== control)
        document.getElementById(`project-share-${section}`)?.focus()
    }
  )

  const run = async (section: string, work: () => Promise<unknown>, failure: string) => {
    changed = { control: document.activeElement, section }
    setError(null)
    try {
      await work()
      return true
    } catch {
      setError(failure)
      return false
    }
  }

  const changeVisibility = (next: ProjectVisibility) => {
    const previous = visibility()
    setVisibilityValue(next)
    void run(
      'visibility',
      () => setVisibility.mutateAsync(next),
      'Visibility could not be changed. Try again.'
    ).then((saved) => {
      if (!saved) setVisibilityValue(previous)
    })
  }

  const addCandidate = () => {
    const userId = candidate()
    if (!userId) return
    void run(
      'members',
      () => setMember.mutateAsync({ role: candidateRole(), userId }),
      'That member could not be added. Try again.'
    ).then((saved) => {
      if (saved) setCandidate('')
    })
  }

  const invite = () => {
    const email = inviteEmail().trim()
    if (!email) return
    setInviteLink(null)
    setCopied(false)
    void run(
      'invite',
      async () => {
        const created = await createInvitation.mutateAsync({ email, role: inviteRole() })
        setInviteLink(new URL(created.acceptPath, window.location.origin).toString())
        setInviteEmail('')
      },
      'Couldn’t create the invite. Check the email.'
    )
  }

  const revoke = (invitation: WorkspaceInvitationSummary) =>
    void run(
      'pending',
      () => revokeInvitation.mutateAsync(invitation.id),
      'The invitation could not be revoked. Try again.'
    )

  const copyLink = () => {
    const link = inviteLink()
    if (!link) return
    void navigator.clipboard
      .writeText(link)
      .then(() => setCopied(true))
      .catch(() => setError('Copy failed. Select the link and copy it manually.'))
  }

  return (
    <ModalDialog
      class="max-h-full overflow-y-auto"
      open={props.open}
      onClose={props.onClose}
      title={`Share ${props.project.name}`}
      description={canManage() ? 'Choose who can see this project.' : 'Who can see this project.'}
    >
      <div class="flex min-w-0 flex-col gap-6">
        <section class="flex flex-col gap-3" aria-labelledby="project-share-visibility">
          <Heading as="h3" size="subsection" id="project-share-visibility" tabindex={-1}>
            Who can see this project
          </Heading>
          <RadioGroup
            aria-labelledby="project-share-visibility"
            value={visibility()}
            disabled={!canManage() || setVisibility.isPending}
            onChange={(value) => changeVisibility(value === 'members' ? 'members' : 'workspace')}
          >
            <RadioGroupItem value="workspace" label="Everyone in the workspace" />
            <RadioGroupItem value="members" label="Only people you add" />
          </RadioGroup>
          <Show when={visibility() === 'workspace' && listed().length}>
            <p class="text-sm text-muted-foreground">Roles apply when access is limited.</p>
          </Show>
        </section>

        <section class="flex flex-col gap-3" aria-labelledby="project-share-members">
          <Heading as="h3" size="subsection" id="project-share-members" tabindex={-1}>
            People on this project
          </Heading>
          <Show
            when={listed().length}
            fallback={
              <p class="text-sm text-muted-foreground">
                No one added. Owners and admins always have access.
              </p>
            }
          >
            <ul class="flex flex-col gap-2" aria-label="Project members">
              <For each={listed()} keyed={(member) => member.userId}>
                {(member) => (
                  <li class="flex flex-wrap items-center justify-end gap-2">
                    <span class="min-w-32 flex-1 truncate text-sm" title={memberLabel(member())}>
                      {memberLabel(member())}
                    </span>
                    <ChoiceGroup
                      aria-label={`Role for ${memberLabel(member())}`}
                      size="xs"
                      value={member().role}
                      disabled={!canManage() || setMember.isPending}
                      options={PROJECT_ROLE_OPTIONS}
                      onChange={(role) =>
                        void run(
                          'members',
                          () => setMember.mutateAsync({ role, userId: member().userId }),
                          'The role could not be changed. Try again.'
                        )
                      }
                    />
                    <Show when={canManage()}>
                      <ActionButton
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        tooltip={`Remove ${memberLabel(member())} from this project`}
                        aria-label={`Remove ${memberLabel(member())}`}
                        disabled={removeMember.isPending}
                        onClick={() =>
                          void run(
                            'members',
                            () => removeMember.mutateAsync(member().userId),
                            'That member could not be removed. Try again.'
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
          <Show when={canManage() && candidates().length}>
            <div class="flex flex-col gap-2">
              <Label for="project-share-add-member">Add a workspace member</Label>
              <div class="flex flex-wrap items-center gap-2">
                {/* The published combobox paints its field chrome on
                   ComboboxControl; composing the input bare (ValueCombobox
                   without a control) rendered the search with no border or
                   fill next to the row's other fields. */}
                <Combobox
                  options={candidates()}
                  optionValue="value"
                  optionTextValue={(choice) => String(choice.label)}
                  optionLabel={(choice) => choice.label}
                  value={candidates().find((choice) => choice.value === candidate()) ?? null}
                  onChange={(option) => option && setCandidate(String(option.value))}
                  itemComponent={(itemProps) => (
                    <ComboboxItem item={itemProps.item}>
                      <span class="block truncate">{itemProps.item.rawValue.label}</span>
                    </ComboboxItem>
                  )}
                >
                  <ComboboxControl class="min-w-40 flex-1">
                    <ComboboxInput id="project-share-add-member" placeholder="Search members" />
                  </ComboboxControl>
                  <ComboboxContent class="w-(--anchor-width)" />
                </Combobox>
                <ChoiceGroup
                  aria-label="Role for the new member"
                  value={candidateRole()}
                  options={PROJECT_ROLE_OPTIONS}
                  onChange={setCandidateRole}
                />
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!candidate() || setMember.isPending}
                  onClick={addCandidate}
                >
                  Add
                </Button>
              </div>
            </div>
          </Show>
        </section>

        <Show when={canManage()}>
          <section class="flex flex-col gap-3" aria-labelledby="project-share-invite">
            <Heading as="h3" size="subsection" id="project-share-invite">
              Invite someone new to the workspace
            </Heading>
            <form
              class="flex flex-wrap items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                invite()
              }}
            >
              <Input
                class="min-w-40 flex-1"
                type="email"
                required
                maxlength={320}
                aria-label="Email address to invite"
                placeholder="name@example.com"
                value={inviteEmail()}
                onInput={(event) => setInviteEmail(event.currentTarget.value)}
              />
              <ChoiceGroup
                aria-label="Workspace role for the invitation"
                value={inviteRole()}
                options={INVITATION_ROLE_OPTIONS}
                onChange={setInviteRole}
              />
              <Button type="submit" disabled={createInvitation.isPending}>
                <Show when={createInvitation.isPending}>
                  <Spinner size="inline" label={false} />
                </Show>
                Create link
              </Button>
            </form>
            <Show when={inviteLink()}>
              {(link) => (
                <div class="flex flex-col gap-2">
                  <Label for="project-share-invite-link">Invitation link</Label>
                  <div class="flex items-center gap-2">
                    <Input
                      // Shown once, and only here: the person who asked for it is taken to it.
                      ref={(element) => queueMicrotask(() => element.focus())}
                      id="project-share-invite-link"
                      class="min-w-0 flex-1"
                      readonly
                      value={link()}
                      onFocus={(event) => event.currentTarget.select()}
                    />
                    <Button type="button" variant="secondary" onClick={copyLink}>
                      {copied() ? 'Copied' : 'Copy link'}
                    </Button>
                  </div>
                  <p class="text-sm text-muted-foreground">
                    Shown once. Single use, valid 7 days. Share it yourself.
                  </p>
                </div>
              )}
            </Show>
          </section>

          <section class="flex flex-col gap-3" aria-labelledby="project-share-pending">
            <Heading as="h3" size="subsection" id="project-share-pending" tabindex={-1}>
              Pending invitations
            </Heading>
            <Show
              when={pending().length}
              fallback={
                <p class="text-sm text-muted-foreground">
                  No invitations are waiting to be accepted.
                </p>
              }
            >
              <ul class="flex flex-col gap-2" aria-label="Pending invitations">
                <For each={pending()}>
                  {(invitation) => (
                    <li class="flex items-center gap-2">
                      <span class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                        <span class="max-w-full truncate text-sm" title={invitation.email}>
                          {invitation.email}
                        </span>
                        <span class="truncate text-xs text-muted-foreground">
                          {invitationDetail(invitation)}
                        </span>
                      </span>
                      <AlertDialog>
                        <AlertDialogTrigger
                          as={Button}
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Revoke the invitation for ${invitation.email}`}
                          disabled={revokeInvitation.isPending}
                        >
                          Revoke
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>Revoke this invitation?</AlertDialogTitle>
                            <AlertDialogDescription>
                              The link sent to {invitation.email} stops working immediately. You can
                              create a new one later.
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel as={Button} type="button" variant="outline">
                              Keep invitation
                            </AlertDialogCancel>
                            <AlertDialogAction
                              as={Button}
                              type="button"
                              variant="destructive"
                              onClick={() => revoke(invitation)}
                            >
                              Revoke
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </section>
        </Show>
      </div>
    </ModalDialog>
  )
}
