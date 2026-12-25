import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type { RoamConnection, RoamError } from '@adea-ai/types/roam/core'
import type { RoamEffectivePrompt, RoamPromptOps } from '@adea-ai/types/roam/prompts'
import { Button } from '@adea-ai/ui/components/ui/button'
import { CodeBlock } from '@adea-ai/ui/components/ui/code-block'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createEffect, createSignal, For, Show } from 'solid-js'

import { promptErrorCopy, sectionTitle } from './prompts-model'

type Read =
  | Readonly<{ state: 'reading' }>
  | Readonly<{ state: 'read'; prompt: RoamEffectivePrompt | null }>
  | Readonly<{ state: 'failed'; error: RoamError }>

/** The prompt a chat's agent has, exactly as it was last sent. */
export function RoamEffectivePromptPanel(props: {
  roam: RoamConnection<RoamPromptOps>
  session: string
  /** One of its subagents' conversations; the session's own without it. */
  conversation?: string
}) {
  const [round, setRound] = createSignal(0)
  const [read, setRead] = createSignal<Read>({ state: 'reading' })
  const prompt = () => {
    const now = read()
    return now.state === 'read' ? now : undefined
  }
  createEffect(
    () => [props.roam, props.session, props.conversation, round()] as const,
    ([roam, session, conversation]) => {
      setRead({ state: 'reading' })
      const reading = new AbortController()
      const { signal } = reading
      const asked = { session, ...(conversation ? { conversation } : {}) }
      void roam.call('prompts.effective', asked, { signal }).then(
        (found) => !signal.aborted && setRead({ state: 'read', prompt: found }),
        (error: RoamError) => !signal.aborted && setRead({ state: 'failed', error })
      )
      return () => reading.abort()
    }
  )

  return (
    <div class="flex flex-col gap-3" data-roam-effective-prompt="">
      <div class="flex items-start justify-between gap-3">
        <Text variant="caption" tone="muted">
          What the agent was last told, word for word. It changes with its next answer when you
          change instructions, skills or tools.
        </Text>
        <Show when={read().state !== 'reading'}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setRound((count) => count + 1)}
          >
            {read().state === 'failed' ? 'Try again' : 'Read again'}
          </Button>
        </Show>
      </div>
      <Show when={read().state === 'reading'}>
        <LoadingSkeleton label="Reading the prompt" shape="lines" count={4} />
      </Show>
      <Show when={read().state === 'failed'}>
        <EmptyDescription role="status">
          {promptErrorCopy((read() as Extract<Read, { state: 'failed' }>).error)}
        </EmptyDescription>
      </Show>
      <Show when={prompt()}>
        {(found) => (
          <Show
            when={found().prompt}
            fallback={
              <EmptyDescription>The agent has no prompt before its first answer.</EmptyDescription>
            }
          >
            {(shown) => (
              <>
                <Show
                  when={shown().sections.length > 0}
                  fallback={
                    <CodeBlock complete code={shown().text} title="Prompt" maxHeight={360} wrap />
                  }
                >
                  <For each={shown().sections} keyed={(section) => section.key}>
                    {(section) => (
                      <CodeBlock
                        complete
                        code={section().text}
                        title={sectionTitle(section().key)}
                        maxHeight={240}
                        wrap
                        data-roam-prompt-section={section().key}
                      />
                    )}
                  </For>
                </Show>
                <Show when={shown().tools.length > 0}>
                  <CodeBlock
                    complete
                    code={shown().tools.join('\n')}
                    title={`Tools (${shown().tools.length})`}
                    maxHeight={240}
                    wrap
                  />
                </Show>
              </>
            )}
          </Show>
        )}
      </Show>
    </div>
  )
}
