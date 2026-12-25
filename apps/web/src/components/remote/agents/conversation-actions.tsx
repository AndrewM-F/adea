import { createSignal, Show } from 'solid-js'
import { useNavigate } from '@tanstack/solid-router'
import { Ellipsis, MailOpen, Pencil, Pin, PinOff, Trash2 } from '@lucide/solid'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { toast } from '@adea-ai/ui/components/ui/toast'

import lazyComponent from '../../lazy-component'
import {
  deleteRemoteConversation,
  renameRemoteConversation,
  setRemoteConversationUnread,
  type RemoteConversation,
} from '../../../lib/remote-chat'
import { conversationKey } from '../../../lib/remote-conversation-list'
import { roamConversations } from '../../../lib/remote-roam'
import { roamSessionAt } from '../../../lib/remote-roam-conversations'
import { useRemoteShell } from '../shell/remote-shell-context'

// The desktop app's own rename dialog; its chunk loads when someone renames.
const RenameDialog = lazyComponent(
  () =>
    import('@adea-ai/workspace-ui/create-workspace-dialogs').then(
      ({ RenameConversationDialog }) => RenameConversationDialog
    ),
  { ssr: false, dismiss: (props) => props.onClose() }
)

/** What can be done with a conversation from its row: pin, rename, mark unread, delete. */
export function ConversationActions(props: {
  conversation: RemoteConversation
  /** It is the one on screen, so deleting it leaves its page. */
  current: boolean
  pinned: boolean
  onTogglePin: () => void
}) {
  const { refetchConversations, forgetConversation, lastConversation } = useRemoteShell()
  const navigate = useNavigate()
  const [asking, setAsking] = createSignal<'rename' | 'delete'>()
  const [busy, setBusy] = createSignal(false)
  // A Pi Roam conversation is changed on the machine that keeps it. Reading it there marks it read.
  const onMachine = () => roamSessionAt(props.conversation.channelId) !== undefined
  const rename = (title: string) =>
    onMachine()
      ? roamConversations.rename(props.conversation, title)
      : renameRemoteConversation(props.conversation, title)

  async function run(work: () => Promise<void>) {
    setBusy(true)
    try {
      await work()
      refetchConversations()
    } finally {
      setBusy(false)
    }
  }
  const markUnread = (unread: boolean) =>
    void run(() => setRemoteConversationUnread(props.conversation, unread)).catch(() =>
      toast.error(unread ? 'Could not mark it unread' : 'Could not mark it read')
    )
  const remove = () =>
    void run(async () => {
      await (onMachine()
        ? roamConversations.remove(props.conversation)
        : deleteRemoteConversation(props.conversation))
      setAsking(undefined)
      const last = lastConversation()
      if (last && conversationKey(last) === conversationKey(props.conversation))
        forgetConversation()
      if (props.current) await navigate({ to: '/agents' })
    }).catch(() => toast.error('Could not delete the conversation'))

  return (
    <>
      <DropdownMenu placement="bottom-end">
        <DropdownMenuTrigger
          as={ActionButton}
          variant="ghost"
          size="icon-xs"
          touchTarget="comfortable"
          aria-label={`Options for ${props.conversation.title}`}
          tooltip="Options"
        >
          <Ellipsis aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent hideArrow>
          <DropdownMenuItem onSelect={() => props.onTogglePin()}>
            <Show when={props.pinned} fallback={<Pin aria-hidden="true" />}>
              <PinOff aria-hidden="true" />
            </Show>
            {props.pinned ? 'Unpin' : 'Pin'}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setAsking('rename')}>
            <Pencil aria-hidden="true" />
            Rename
          </DropdownMenuItem>
          <Show when={!onMachine()}>
            <DropdownMenuItem onSelect={() => markUnread(!props.conversation.unread)}>
              <MailOpen aria-hidden="true" />
              {props.conversation.unread ? 'Mark read' : 'Mark unread'}
            </DropdownMenuItem>
          </Show>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => setAsking('delete')}>
            <Trash2 aria-hidden="true" />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Show when={asking() === 'rename'}>
        <RenameDialog
          open
          busy={busy()}
          initialTitle={props.conversation.savedTitle}
          onClose={() => setAsking(undefined)}
          onSave={(title) => run(() => rename(title.trim()))}
        />
      </Show>
      <Show when={asking() === 'delete'}>
        <ModalDialog
          open
          onClose={() => setAsking(undefined)}
          title="Delete this conversation?"
          description={
            onMachine()
              ? `“${props.conversation.title}” is removed for good, with the files its agents made for it on your computer.`
              : `“${props.conversation.title}” is removed on all your devices.`
          }
        >
          <div class="flex justify-end gap-2">
            <Button variant="ghost" touchTarget="comfortable" onClick={() => setAsking(undefined)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              touchTarget="comfortable"
              disabled={busy()}
              onClick={remove}
            >
              Delete
            </Button>
          </div>
        </ModalDialog>
      </Show>
    </>
  )
}
