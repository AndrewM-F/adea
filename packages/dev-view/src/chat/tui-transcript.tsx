/*
 * The conversation Chat UI has with an agent CLI running in a terminal (tui-conversation): your
 * messages, and the CLI's replies as read off its screen. The newest reply carries the keys a CLI's
 * menus and prompts take (pick an option, confirm, back out), so a question the CLI asks is answered
 * here as well; Show terminal is always there for anything else.
 */
import { createEffect, createSignal, For, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { ArrowDown, ArrowUp, CornerDownLeft, RotateCcw } from '@lucide/solid'
import { Bubble } from '@adea-ai/ui/components/ui/bubble'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ScrollArea } from '@adea-ai/ui/components/ui/scroll-area'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageCopyAction,
  MessageFooter,
  MessageText,
} from '@adea-ai/ui/components/ui/message'
import { ChatStart } from './chat-start'
import { AgentProgress } from '@adea-ai/app-ui/components/agent-progress'
import { MessageScroller } from '@adea-ai/app-ui/components/message-scroller'

import type { TuiKey } from './model/tui-reply'
import type { TuiTurn } from './tui-conversation'

export function TuiTranscript(props: {
  resetKey: string
  turns: readonly TuiTurn[]
  /** The CLI's own icon beside "Thinking…"; absent, the bot icon. */
  agentMark?: () => JSX.Element
  onPress?: (key: TuiKey) => void
  onResend?: (turnId: string) => void
}): JSX.Element {
  // The reply grows inside a message marked busy, so the log never reads it: say when the CLI starts
  // and stops, as the structured transcript does. The log itself reads an unsent message.
  const [announcement, setAnnouncement] = createSignal('')
  createEffect(
    () => {
      const latest = props.turns.at(-1)
      return { session: props.resetKey, state: latest?.state, unsent: latest?.unsent }
    },
    (now, before) => {
      if (now.session !== before?.session) return void setAnnouncement('')
      if (now.state === before.state) return
      if (now.state === 'working') setAnnouncement('Assistant is responding')
      else setAnnouncement(now.unsent ? '' : 'Response finished')
    }
  )
  return (
    <MessageScroller
      announcement={announcement()}
      data-dev-chat-stream=""
      data-chat-tui=""
      aria-label="Conversation transcript"
      resetKey={props.resetKey}
    >
      <Show when={props.turns.length > 0} fallback={<ChatStart />}>
        {/* Keyed by id: each screen read makes a new turn object, and keying by object would
            remount the reply on every read. */}
        <For each={props.turns} keyed={(turn) => turn.id}>
          {(turn, index) => (
            <TuiTurnView
              turn={turn()}
              last={index() === props.turns.length - 1}
              agentMark={props.agentMark}
              onPress={props.onPress}
              onResend={props.onResend}
            />
          )}
        </For>
      </Show>
    </MessageScroller>
  )
}

function TuiTurnView(props: {
  turn: TuiTurn
  last: boolean
  agentMark?: () => JSX.Element
  onPress?: (key: TuiKey) => void
  onResend?: (turnId: string) => void
}): JSX.Element {
  const working = () => props.turn.state === 'working'
  return (
    <>
      <Message
        role="user"
        label="You"
        anchorId={`${props.turn.id}:user`}
        data-entry-id={props.turn.id}
      >
        <Bubble>{props.turn.text}</Bubble>
        {/* The CLI was asking its own question, so the message was not sent: the reply shows it. */}
        <Show when={props.turn.unsent}>
          <MessageFooter data-chat-tui-unsent="">Not sent</MessageFooter>
        </Show>
      </Message>
      <Message
        role="assistant"
        label="Assistant"
        anchorId={`${props.turn.id}:reply`}
        streaming={working()}
        data-chat-tui-reply=""
        data-state={props.turn.state}
      >
        <MessageContent>
          <Show when={props.turn.reply}>
            <MessageText text={props.turn.reply} streaming={working()} />
          </Show>
          <Show when={working() && !props.turn.reply}>
            <AgentProgress mark={props.agentMark} />
          </Show>
        </MessageContent>
        <Show when={props.last && props.onPress}>
          {(press) => (
            <MessageFooter>
              <TuiActions>
                <Show when={props.turn.unsent && props.onResend}>
                  {(resend) => (
                    <MessageAction
                      label="Send again"
                      data-chat-tui-resend=""
                      onClick={() => resend()(props.turn.id)}
                    >
                      <RotateCcw />
                    </MessageAction>
                  )}
                </Show>
                <Show when={!working() && props.turn.reply}>
                  <MessageCopyAction text={props.turn.reply} />
                </Show>
                <TuiKeys onPress={press()} />
              </TuiActions>
            </MessageFooter>
          )}
        </Show>
        <Show when={!props.last && props.turn.reply}>
          <MessageFooter>
            <MessageActions>
              <MessageCopyAction text={props.turn.reply} />
            </MessageActions>
          </MessageFooter>
        </Show>
      </Message>
    </>
  )
}

/**
 * The row the keys sit in. They answer a question the CLI is asking, so they always show;
 * `MessageActions` hides its row until the message is hovered.
 */
function TuiActions(props: { children: JSX.Element }): JSX.Element {
  return (
    <div class="flex items-center gap-1" data-chat-tui-keys="">
      {props.children}
    </div>
  )
}

/** The keys a CLI's menus and prompts take: move, choose, back out. */
function TuiKeys(props: { onPress: (key: TuiKey) => void }): JSX.Element {
  return (
    <>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Up"
        tooltip="Up: move in the CLI's menu"
        onClick={() => props.onPress('up')}
      >
        <ArrowUp />
      </ActionButton>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Down"
        tooltip="Down: move in the CLI's menu"
        onClick={() => props.onPress('down')}
      >
        <ArrowDown />
      </ActionButton>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Enter"
        tooltip="Enter: choose or confirm in the CLI"
        onClick={() => props.onPress('enter')}
      >
        <CornerDownLeft />
      </ActionButton>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label="Escape"
        title="Escape"
        onClick={() => props.onPress('escape')}
      >
        Esc
      </Button>
    </>
  )
}

/**
 * Chat UI over a CLI whose session chat reads from its own log: while the CLI holds a tool call
 * and its screen stands still, it is most likely asking the person (Claude Code's "Do you want to
 * proceed?"). The bottom of its screen shows here with the keys that answer it, so the question is
 * answered without leaving chat; Show terminal stays in the header for anything else.
 */
export function TuiPromptPanel(props: {
  screen: string
  onPress: (key: TuiKey) => void
}): JSX.Element {
  return (
    <Message role="assistant" label="CLI" data-chat-tui-prompt="">
      <MessageContent>
        {/* The screen scrolls, so the keys that answer it stay in a short pane. */}
        <ScrollArea orientation="both" role="group" aria-label="CLI screen" data-chat-tui-screen="">
          <MessageText text={props.screen} />
        </ScrollArea>
      </MessageContent>
      <MessageFooter>
        <TuiActions>
          <TuiKeys onPress={props.onPress} />
        </TuiActions>
      </MessageFooter>
    </Message>
  )
}
