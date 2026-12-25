/**
 * An HTML widget an agent made (`pi.html-widgets.widget`), run in a locked-down frame. Its code runs
 * only after the person asks for it, one version at a time, and never by itself when a newer version
 * arrives.
 */
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamWidgetOps, WidgetEvent, WidgetPresence } from '@adea-ai/types/roam/widgets'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { CodeBlock } from '@adea-ai/ui/components/ui/code-block'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import {
  AppWindow,
  ChevronLeft,
  ChevronRight,
  LockKeyhole,
  RotateCw,
  Square,
  TriangleAlert,
} from '@lucide/solid'
import { createMemo, createSignal, onCleanup, onSettled, Show } from 'solid-js'

import { keepFocus } from './keep-place'
import { sameCaller } from './board-model'
import { roamNotice } from './roam-notice'
import { RoamPeople } from './roam-people'
import { WIDGET_HOLDER, WIDGET_SANDBOX } from './widget-frame'
import {
  createWidgetSession,
  type WidgetPhase,
  type WidgetSendRequest,
  type WidgetSession,
} from './widget-session'

export type WidgetViewProps = Readonly<{
  roam: RoamConnection<RoamWidgetOps>
  workspace: string
  widget: string
  name: string
  /** Whether a value the person sends to the session's agent may start a run here. */
  agentRuns: boolean
}>

type Run = Readonly<{ version: number; frame: string }>

export function WidgetView(props: WidgetViewProps) {
  const [newest, setNewest] = createSignal<number>()
  /** An older version the person went to; the newest while there is none. */
  const [picked, setPicked] = createSignal<number>()
  const [run, setRun] = createSignal<Run>()
  const [present, setPresent] = createSignal<readonly WidgetPresence[]>([])
  const [live, setLive] = createSignal(false)
  const [ended, setEnded] = createSignal<'revoked' | 'failed'>()
  /** The last value of each kind, for a frame that starts later. */
  const known = new Map<WidgetEvent['kind'], WidgetEvent>()
  let session: WidgetSession | undefined

  const version = () => run()?.version ?? picked() ?? newest()
  const others = createMemo(() => {
    const frame = run()?.frame
    const mine = present().find((one) => one.frame === frame)?.by
    return present().filter((one) => !mine || !sameCaller(one.by, mine))
  })
  const revoked = () => {
    setRun(undefined)
    setEnded('revoked')
  }

  onSettled(() =>
    props.roam.watch(
      'widgets.watchWidget',
      { workspace: props.workspace, widget: props.widget },
      {
        onEvent(event) {
          known.set(event.kind, event)
          if (event.kind === 'newest') setNewest(event.newest.version)
          else if (event.kind === 'present') setPresent(event.present)
          else if (event.kind === 'access') setLive(event.live)
          session?.event(event)
        },
        onEnd(error) {
          setRun(undefined)
          setEnded(
            error?.code === 'forbidden' || error?.code === 'not_found' ? 'revoked' : 'failed'
          )
        },
      }
    )
  )

  const start = (shown = version()) => {
    if (shown !== undefined) setRun({ version: shown, frame: crypto.randomUUID() })
  }
  const step = (by: number) => {
    const next = (version() ?? 1) + by
    setRun(undefined)
    setPicked(next === newest() ? undefined : next)
  }

  return (
    <section
      ref={keepFocus}
      class="relative flex h-full min-h-0 flex-col bg-background"
      aria-label={props.name}
    >
      <Show when={newest() === undefined && !ended()}>
        <LoadingBar label="Opening the widget" />
      </Show>
      <div class="flex flex-wrap items-center gap-1 border-b border-border px-2 py-1">
        <Show when={version()}>
          {(shown) => (
            <>
              <ActionButton
                variant="ghost"
                size="icon-sm"
                tooltip="Previous version"
                aria-label="Previous version"
                disabled={shown() <= 1 || !!ended()}
                onClick={() => step(-1)}
              >
                <ChevronLeft aria-hidden="true" />
              </ActionButton>
              <span class="truncate text-sm text-muted-foreground tabular-nums" aria-live="polite">
                Version {shown()} of {newest()}
              </span>
              <ActionButton
                variant="ghost"
                size="icon-sm"
                tooltip="Next version"
                aria-label="Next version"
                disabled={shown() >= (newest() ?? 1) || !!ended()}
                onClick={() => step(1)}
              >
                <ChevronRight aria-hidden="true" />
              </ActionButton>
            </>
          )}
        </Show>
        <Show when={run() && picked() === undefined && run()!.version < (newest() ?? 0)}>
          <Button variant="secondary" size="sm" onClick={() => start(newest())}>
            Run the new version
          </Button>
        </Show>
        <div class="ms-auto flex items-center gap-1">
          <Show when={newest() !== undefined && !live() && !ended()}>
            <Badge variant="warning">Reconnecting</Badge>
          </Show>
          <RoamPeople label="Also using it" views={others()} />
          <Show when={run()}>
            <ActionButton
              variant="ghost"
              size="icon-sm"
              tooltip="Start again"
              aria-label="Start again"
              onClick={() =>
                setRun((before) => before && { ...before, frame: crypto.randomUUID() })
              }
            >
              <RotateCw aria-hidden="true" />
            </ActionButton>
            <ActionButton
              variant="ghost"
              size="icon-sm"
              tooltip="Stop the widget"
              aria-label="Stop the widget"
              onClick={() => setRun(undefined)}
            >
              <Square aria-hidden="true" />
            </ActionButton>
          </Show>
        </div>
      </div>
      <Show
        when={!ended()}
        fallback={
          <EmptyState
            icon={<LockKeyhole aria-hidden="true" />}
            title={
              ended() === 'revoked'
                ? 'This widget is no longer shared with you'
                : 'The widget closed'
            }
            detail={
              ended() === 'revoked'
                ? 'Someone removed your access or deleted it. Ask the session’s owner to share it again.'
                : 'Pi Roam ended the connection. Open the widget again to go on.'
            }
          />
        }
      >
        <Show
          when={run()}
          keyed
          fallback={
            <Show when={newest() !== undefined}>
              <EmptyState
                icon={<AppWindow aria-hidden="true" />}
                title={props.name}
                detail="An agent wrote this page. It runs shut off from ADEA, your files and the internet. What you enter in it is shared with everyone who can open it."
                action={() => start()}
                actionLabel="Run widget"
              />
            </Show>
          }
        >
          {(current: Run) => (
            <RunningWidget
              {...props}
              run={current}
              known={known}
              onSession={(next) => {
                session = next
              }}
              // The next run is built before this one is taken down.
              onSessionEnd={(last) => {
                if (session === last) session = undefined
              }}
              onRevoked={revoked}
            />
          )}
        </Show>
      </Show>
    </section>
  )
}

const pretty = (json: string) => {
  try {
    return JSON.stringify(JSON.parse(json), null, 2)
  } catch {
    return json
  }
}

function RunningWidget(
  props: WidgetViewProps & {
    run: Run
    known: ReadonlyMap<string, WidgetEvent>
    onSession(session: WidgetSession): void
    onSessionEnd(session: WidgetSession | undefined): void
    onRevoked(): void
  }
) {
  const [phase, setPhase] = createSignal<WidgetPhase>('loading')
  const [asking, setAsking] = createSignal<WidgetSendRequest>()
  let holder: HTMLIFrameElement | undefined
  let session: WidgetSession | undefined

  const received = (event: MessageEvent) => {
    if (holder && event.source === holder.contentWindow) session?.received(event.data)
  }
  // Listening before the frame is in the page: its first message is that it is ready.
  window.addEventListener('message', received)
  onCleanup(() => window.removeEventListener('message', received))

  session = createWidgetSession({
    roam: props.roam,
    workspace: props.workspace,
    widget: props.widget,
    name: props.name,
    version: props.run.version,
    frame: props.run.frame,
    post: (message) => holder?.contentWindow?.postMessage(message, '*'),
    onPhase: setPhase,
    onSendRequest: (request) => {
      // Without a run gate for this session there is nothing to ask the person about.
      if (request && !props.agentRuns) void session?.answerSend(request.id, false)
      else setAsking(request)
    },
    onRevoked: () => props.onRevoked(),
  })
  for (const event of props.known.values()) session.event(event)
  props.onSession(session)
  onCleanup(() => {
    session?.stop()
    props.onSessionEnd(session)
  })

  onSettled(() => {
    const tell = () => {
      if (!holder) return
      session?.seen({
        width: holder.clientWidth,
        height: holder.clientHeight,
        visible: document.visibilityState === 'visible',
      })
    }
    const resized = new ResizeObserver(tell)
    if (holder) resized.observe(holder)
    document.addEventListener('visibilitychange', tell)
    return () => {
      resized.disconnect()
      document.removeEventListener('visibilitychange', tell)
    }
  })

  const answer = (allowed: boolean) => {
    const request = asking()
    if (!request) return
    session?.answerSend(request.id, allowed).catch((error: unknown) => {
      roamNotice('It was not sent to the agent.', error)
    })
  }

  return (
    <div class="relative min-h-0 flex-1">
      <Show when={phase() === 'loading'}>
        <LoadingBar label="Starting the widget" />
      </Show>
      <Show
        when={phase() === 'loading' || phase() === 'running'}
        fallback={
          <EmptyState
            icon={<TriangleAlert aria-hidden="true" />}
            title={
              phase() === 'unsupported'
                ? 'This widget cannot run here'
                : 'The widget could not be read'
            }
            detail={
              phase() === 'unsupported'
                ? 'It was made for a newer Pi Roam than this version of ADEA knows. Update ADEA to run it.'
                : 'Pi Roam did not hand over the page. Start it again.'
            }
          />
        }
      >
        <iframe
          ref={(element) => {
            holder = element
          }}
          class="size-full border-0 bg-white"
          title={props.name}
          sandbox={WIDGET_SANDBOX}
          referrerpolicy="no-referrer"
          srcdoc={WIDGET_HOLDER}
        />
      </Show>
      <AlertDialog
        open={asking() !== undefined}
        onOpenChange={(open) => {
          if (!open) answer(false)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send this to the agent?</AlertDialogTitle>
            <AlertDialogDescription>
              The widget wants to send it as your message. It starts a run on your model account.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Show when={asking()}>
            {(request) => <CodeBlock complete code={pretty(request().json)} language="json" />}
          </Show>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline">
              Don’t send
            </AlertDialogCancel>
            <AlertDialogAction as={Button} type="button" onClick={() => answer(true)}>
              Send
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
