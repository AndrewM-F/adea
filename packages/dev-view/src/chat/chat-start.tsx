import { type JSX } from '@solidjs/web'
import { Heading } from '@adea-ai/ui/components/ui/typography'

/**
 * What a chat with nothing in it yet shows: Agent view's new conversation question, on its own.
 * Every empty chat surface uses it, so Dev's chat and Agent view never drift apart again.
 */
export function ChatStart(): JSX.Element {
  return (
    <div class="flex min-h-full items-center justify-center px-4 py-10" data-chat-start="">
      <Heading as="h2" size="title" class="text-center">
        What should we work on?
      </Heading>
    </div>
  )
}
