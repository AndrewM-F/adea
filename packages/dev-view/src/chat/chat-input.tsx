import { omit, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { ChatComposer, type ChatComposerProps } from '@adea-ai/ui/components/conversation'
import {
  AtomicChatComposer,
  type ChatComposerPasteTokens,
} from '@adea-ai/ui/components/conversation/atomic'

/**
 * The frame the design system's composer box sits in (`chat-composer-shell`): centred, at most
 * 56rem wide, 1rem in from each side. A row above or under the box, such as a status banner or the
 * footer line, takes the same frame so its edges line up with the box's at every width.
 */
export const CHAT_INPUT_FRAME_CLASS = 'mx-auto w-full max-w-4xl px-4'

type SharedComposerProps = Omit<ChatComposerProps, 'onSubmit' | 'onValueChange'>

export type ChatInputSubmission = Readonly<{
  text: string
  action: 'send' | 'steer' | 'queue'
  /** The paste tokens behind `text`; empty without `pasteTokens`. */
  blocks: Parameters<ChatComposerPasteTokens['onChange']>[0]['blocks']
}>

export type ChatInputProps = SharedComposerProps & {
  /** The region's accessible name, e.g. "Message composer" or "Chat composer". */
  label: string
  /** Plain typing; a host with paste tokens passes `pasteTokens` and follows them instead. */
  onValueChange?: (value: string) => void
  /** Long pastes become atomic tokens over the host-owned blocks (Dev chat). */
  pasteTokens?: ChatComposerPasteTokens
  onSubmit: (input: ChatInputSubmission) => void | Promise<void>
  /** One line under the box, such as what still needs setting up before a send. */
  footer?: JSX.Element
  /** Classes for the region around the box, layout only. */
  class?: string
  /** The region, for host listeners such as an insert from Files. */
  ref?: (element: HTMLElement) => void
  onPaste?: (event: ClipboardEvent) => void
  /** Data attributes on the region that host features look up. */
  dataset?: Readonly<Record<`data-${string}`, string | undefined>>
}

/**
 * The one chat input Agent view and Dev chat share: the design system's chat composer, with its
 * mention menu, reply strip, staged files, live status and the toolbar's start and end slots. The
 * views differ only in what they put in those slots, and Dev chat's paste tokens.
 */
export function ChatInput(props: ChatInputProps): JSX.Element {
  const shared = omit(
    props,
    'label',
    'onValueChange',
    'pasteTokens',
    'onSubmit',
    'footer',
    'class',
    'ref',
    'onPaste',
    'dataset'
  )
  return (
    <section
      // The composer's width, not the window's, decides when its control pills fold to their icons.
      class={props.class ? `@container/composer ${props.class}` : '@container/composer'}
      aria-label={props.label}
      ref={(element) => props.ref?.(element)}
      onPaste={(event) => props.onPaste?.(event)}
      {...props.dataset}
    >
      <Show
        when={props.pasteTokens}
        fallback={
          <ChatComposer
            {...shared}
            onValueChange={(value) => props.onValueChange?.(value)}
            onSubmit={(input) => props.onSubmit({ ...input, blocks: [] })}
          />
        }
      >
        {(pasteTokens) => (
          <AtomicChatComposer {...shared} pasteTokens={pasteTokens()} onSubmit={props.onSubmit} />
        )}
      </Show>
      <Show when={props.footer}>
        {(footer) => (
          <div data-slot="chat-input-footer" class={CHAT_INPUT_FRAME_CLASS}>
            {footer()}
          </div>
        )}
      </Show>
    </section>
  )
}
