import { Button } from '@adea-ai/ui/components/ui/button'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { type Component, For } from 'solid-js'
import type { JSX } from '@solidjs/web'

/** A view's setup: how far it is, Skip setup, the stage's title, and the stage. */
export function SetupFrame(props: {
  view: 'agent' | 'dev'
  /** The stage that is open, and its place from 0 to 1. */
  stage: string
  progress: number
  title: string
  /** The title, which takes focus when the stage changes. */
  titleRef: (element: HTMLHeadingElement) => void
  onSkipSetup: () => void
  children: JSX.Element
}): JSX.Element {
  const titleId = () => `${props.view}-onboarding-title`
  return (
    <section
      class="flex h-full min-h-0 flex-col items-center overflow-y-auto px-6 py-10 outline-none"
      aria-labelledby={titleId()}
      {...{ [`data-${props.view}-onboarding`]: props.stage }}
    >
      <div class="flex w-full max-w-2xl flex-col gap-6">
        <div class="flex items-center gap-3">
          <Progress class="flex-1" aria-label="Setup progress" value={props.progress * 100} />
          <Button type="button" variant="ghost" size="sm" onClick={() => props.onSkipSetup()}>
            Skip setup
          </Button>
        </div>
        <Heading
          size="page"
          id={titleId()}
          tabindex={-1}
          ref={(element) => props.titleRef(element)}
        >
          {props.title}
        </Heading>
        {props.children}
      </div>
    </section>
  )
}

/** What a view is for, one short line each. */
export function SetupPoints(props: {
  points: readonly Readonly<{
    icon: Component<{ class?: string; 'aria-hidden'?: 'true' }>
    text: string
  }>[]
}): JSX.Element {
  return (
    <ul class="flex flex-col gap-3">
      <For each={props.points}>
        {(point) => (
          <li class="flex items-center gap-3">
            <span class="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted">
              <point.icon class="size-4" aria-hidden="true" />
            </span>
            <Text as="span">{point.text}</Text>
          </li>
        )}
      </For>
    </ul>
  )
}
