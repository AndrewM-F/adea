import { Bot, CircleUserRound } from '@lucide/solid'
import { children as resolveChildren, createSignal, Show } from 'solid-js'
import { ConversationAvatar as SharedConversationAvatar } from '@adea-ai/ui/components/conversation'
import { externalAgentMarkProvider } from './agent-avatars'
import { staticIcon } from './static-icon'

// A transcript draws one per message; each is built once and copied.
const userGlyph = staticIcon(CircleUserRound)
const agentGlyph = staticIcon(Bot)

/**
 * An agent/user avatar image that falls back to the voice's glyph when the
 * reference is missing or fails to load — the content a conversation avatar
 * carries in Adea, where every speaker may have a remote avatar reference.
 */
function AvatarContent(props: { avatarRef?: string; kind: 'agent' | 'system' | 'user' }) {
  // A new reference gets a fresh try: the failure resets whenever the reference changes.
  // `ownedWrite`: a DOM may dispatch `error` synchronously while the `src` attribute is set during
  // render (AgentAvatarMark has the same case).
  const [imageFailed, setImageFailed] = createSignal(
    () => {
      void props.avatarRef
      return false
    },
    { ownedWrite: true }
  )

  const externalMark = () => externalAgentMarkProvider(props.avatarRef)

  return (
    <Show
      when={externalMark()}
      fallback={
        <Show
          when={props.avatarRef && !imageFailed()}
          fallback={props.kind === 'user' ? userGlyph() : agentGlyph()}
        >
          <img
            src={props.avatarRef}
            alt=""
            class="size-full rounded-full object-cover"
            loading="lazy"
            decoding="async"
            fetchpriority="low"
            referrerpolicy="no-referrer"
            onError={() => setImageFailed(true)}
          />
        </Show>
      }
    >
      {(provider) => (
        <span
          aria-hidden="true"
          data-external-agent-mark={provider()}
          class="inline-block size-5 bg-foreground"
        />
      )}
    </Show>
  )
}

export function ConversationAvatar(props: {
  avatarRef?: string
  kind: 'agent' | 'system' | 'user'
}) {
  // The shared avatar reads its children twice (to choose its glyph fallback,
  // then to render), and a JSX child is built on each read. Built once here, both
  // reads get the same nodes instead of a second, detached image or glyph per row.
  const content = resolveChildren(() => (
    <AvatarContent avatarRef={props.avatarRef} kind={props.kind} />
  ))
  return <SharedConversationAvatar kind={props.kind}>{content()}</SharedConversationAvatar>
}
