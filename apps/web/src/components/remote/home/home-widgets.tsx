import { createMemo, createUniqueId, For, Match, Show, Switch } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'
import { Link } from '@tanstack/solid-router'
import {
  Activity,
  CalendarClock,
  Gauge,
  MessageCircle,
  MessagesSquare,
  MonitorSmartphone,
  ShieldCheck,
  Sparkles,
} from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Button } from '@adea-ai/ui/components/ui/button'
import { UsageBarRow } from '@adea-ai/workspace-ui/home-widget-kit'
import { followUpWhen, type TaskOverviewItem } from '@adea-ai/workspace-ui/task-overview-model'

import { isOffline } from '../../../lib/offline/status'
import {
  agentAvailability,
  scheduledChecks,
  taskActivity,
  tightestUsage,
  waitingTasks,
} from '../../../lib/remote-home'
import {
  remoteWidget,
  type RemoteWidgetId,
  type RemoteWidgetSize,
} from '../../../lib/remote-home-layout'
import { seenAgo } from '../../../lib/remote-machines'
import { remoteTaskPath } from '../../../lib/remote-tasks'
import type { HomeReadings, Reading } from './home-readings'

export const WIDGET_ICON: Record<RemoteWidgetId, typeof Gauge> = {
  briefing: Sparkles,
  tasks: Activity,
  'needs-you': ShieldCheck,
  agents: MessageCircle,
  machines: MonitorSmartphone,
  schedules: CalendarClock,
  usage: Gauge,
  recent: MessagesSquare,
}

/** What only a machine or a fresh read can tell says so without a network, never that there is none. */
const WHEN_BACK = 'Shows when you’re back online'

/** Rows a full-width widget lists; its page has the rest. */
const ROWS = 3

type WidgetProps = Readonly<{ home: HomeReadings; size: RemoteWidgetSize }>

const taskPath = (item: TaskOverviewItem) => remoteTaskPath(item.task)
const conversationPath = (ref: Readonly<{ workspaceId: string; channelId: string }>) =>
  `/agents/${encodeURIComponent(ref.workspaceId)}/${encodeURIComponent(ref.channelId)}`

/** One widget on Home, drawn from the page's readings. */
export function HomeWidget(props: WidgetProps & Readonly<{ id: RemoteWidgetId }>) {
  return <Dynamic component={BODY[props.id]} home={props.home} size={props.size} />
}

/**
 * A widget's card. The title links to the page that owns what it shows and stretches over the card,
 * so a tap anywhere opens it; rows with their own page sit above that link.
 */
function WidgetCard<T>(props: {
  id: RemoteWidgetId
  to: string
  reading: Reading<T>
  now: number
  attention?: boolean
  children: (value: () => T) => JSX.Element
}) {
  const heading = createUniqueId()
  const stale = () => props.reading.state() === 'stale'
  return (
    <section
      aria-labelledby={heading}
      class={cn(
        'border-border bg-card hover:bg-surface-hover relative flex h-full min-w-0 flex-col gap-2 rounded-xl border p-4',
        { 'border-warning': props.attention }
      )}
    >
      <h3 id={heading} class="text-muted-foreground flex min-w-0 items-center gap-1.5 text-sm">
        <Dynamic
          component={WIDGET_ICON[props.id]}
          class={cn('size-4 shrink-0', { 'text-warning': props.attention })}
          aria-hidden="true"
        />
        <Link
          to={props.to}
          class="focus-visible:after:ring-ring truncate font-medium @max-xs:whitespace-normal outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2"
        >
          {remoteWidget(props.id).title}
        </Link>
      </h3>
      <Switch>
        <Match when={props.reading.state() === 'loading'}>
          <LoadingSkeleton
            label={`Loading ${remoteWidget(props.id).title}`}
            shape="lines"
            count={2}
          />
        </Match>
        <Match when={props.reading.state() === 'failed'}>
          <p class="text-muted-foreground text-sm">Can’t load this now</p>
          <Button
            variant="outline"
            size="sm"
            touchTarget="comfortable"
            class="relative z-10 self-start"
            disabled={props.reading.busy()}
            aria-label={`Try again: ${remoteWidget(props.id).title}`}
            onClick={() => props.reading.refresh()}
          >
            Try again
          </Button>
        </Match>
        <Match when={props.reading.value() !== undefined}>
          {props.children(() => props.reading.value()!)}
          <Show when={stale()}>
            <p class="text-muted-foreground mt-auto truncate text-xs">
              Not up to date
              {props.reading.readAt()
                ? ` · from ${seenAgo(new Date(props.reading.readAt()!).toISOString(), props.now)}`
                : ''}
            </p>
          </Show>
        </Match>
      </Switch>
    </section>
  )
}

/** A figure with a line under it, for a half-width widget. */
function Figure(props: { value: JSX.Element; of?: number; detail: string }) {
  return (
    <>
      <p class="text-2xl font-semibold tabular-nums">
        {props.value}
        <Show when={props.of !== undefined}>
          <span class="text-muted-foreground text-base"> / {props.of}</span>
        </Show>
      </p>
      <p class="text-muted-foreground truncate text-xs">{props.detail}</p>
    </>
  )
}

const Quiet = (props: { children: JSX.Element }) => (
  <p class="text-muted-foreground text-sm">{props.children}</p>
)

/** Rows that each open their own page. */
function LinkRows<T>(props: {
  label: string
  items: readonly T[]
  to: (item: T) => string
  title: (item: T) => string
  detail: (item: T) => string
}) {
  return (
    <ul aria-label={props.label} class="-mx-2 flex flex-col">
      <For each={props.items}>
        {(item) => (
          <li>
            <Link
              to={props.to(item)}
              class="hover:bg-surface-hover relative z-10 flex min-h-11 min-w-0 flex-col justify-center rounded-md px-2 py-1"
            >
              <span class="truncate text-sm font-medium">{props.title(item)}</span>
              <span class="text-muted-foreground truncate text-xs">{props.detail(item)}</span>
            </Link>
          </li>
        )}
      </For>
    </ul>
  )
}

function Briefing(props: WidgetProps) {
  const brief = () => {
    const read = props.home.briefing.value()
    return read?.state === 'brief' ? read.brief : undefined
  }
  const locked = () => props.home.briefing.value()?.state === 'locked'
  const to = () => {
    const shown = brief()
    if (shown) return conversationPath(shown)
    return locked() ? '/approvals' : '/agents'
  }
  return (
    <WidgetCard id="briefing" to={to()} reading={props.home.briefing} now={props.home.now()}>
      {() => (
        <Show
          when={brief()}
          fallback={
            <Quiet>
              {isOffline()
                ? WHEN_BACK
                : locked()
                  ? 'Approve this browser to read what Octy wrote'
                  : 'Octy’s next briefing shows here'}
            </Quiet>
          }
        >
          {(shown) => (
            <>
              <p class="line-clamp-3 text-sm">{shown().text}</p>
              <p class="text-muted-foreground text-xs">
                {seenAgo(shown().createdAt, props.home.now())}
              </p>
            </>
          )}
        </Show>
      )}
    </WidgetCard>
  )
}

function Tasks(props: WidgetProps) {
  return (
    <WidgetCard id="tasks" to="/tasks" reading={props.home.tasks} now={props.home.now()}>
      {(tasks) => {
        const activity = createMemo(() => taskActivity(tasks().items, props.home.now()))
        const figures = () =>
          [
            ['Working', activity().working, 'text-info'],
            ['Needs input', activity().needsInput, 'text-warning'],
            ['Resolved today', activity().resolvedToday, 'text-success'],
          ] as const
        return (
          <dl class="grid gap-2 @3xs:grid-cols-3">
            <For each={figures()} keyed={([label]) => label}>
              {(figure) => (
                <div class="flex min-w-0 flex-col-reverse">
                  <dt class="text-muted-foreground truncate text-xs">{figure()[0]}</dt>
                  <dd
                    class={cn('text-2xl font-semibold tabular-nums', {
                      [figure()[2]]: figure()[1] > 0,
                    })}
                  >
                    {figure()[1]}
                  </dd>
                </div>
              )}
            </For>
          </dl>
        )
      }}
    </WidgetCard>
  )
}

/** Approvals first, since a run is stopped on each of them, then the tasks that asked something. */
function NeedsYou(props: WidgetProps) {
  const approvals = () => props.home.approvals.value()?.approvals ?? []
  const tasks = () => waitingTasks(props.home.tasks.value()?.items ?? [])
  const rows = createMemo(() => [
    ...approvals().map((approval) => ({
      to: '/approvals',
      title: approval.prompt,
      detail: `${approval.channelTitle} · ${approval.workspaceName}`,
    })),
    ...tasks().map((task) => ({
      to: taskPath(task),
      title: task.title,
      detail: [task.update, seenAgo(task.updatedAt, props.home.now())].filter(Boolean).join(' · '),
    })),
  ])
  const locked = () =>
    props.home.approvals.value()?.workspaces.some((entry) => entry.access === 'needs_approval')
  // Two reads stand behind it: it says "nothing" only when both answered.
  const reading: Reading<true> = {
    value: () =>
      rows().length || (props.home.approvals.value() && props.home.tasks.value())
        ? true
        : undefined,
    state: () => {
      const states = [props.home.approvals.state(), props.home.tasks.state()]
      if (states.includes('failed')) return rows().length ? 'stale' : 'failed'
      if (states.includes('loading') && !rows().length) return 'loading'
      return states.includes('stale') ? 'stale' : 'ready'
    },
    busy: () => props.home.approvals.busy() || props.home.tasks.busy(),
    readAt: () => {
      const times = [props.home.approvals.readAt(), props.home.tasks.readAt()].flatMap(
        (at) => at ?? []
      )
      return times.length ? Math.min(...times) : undefined
    },
    error: () => props.home.approvals.error() ?? props.home.tasks.error(),
    refresh: () => {
      props.home.approvals.refresh()
      props.home.tasks.refresh()
    },
  }
  const to = () => (approvals().length || !tasks().length ? '/approvals' : '/tasks')
  return (
    <WidgetCard
      id="needs-you"
      to={to()}
      reading={reading}
      now={props.home.now()}
      attention={rows().length > 0}
    >
      {() => (
        <Show
          when={rows().length > 0}
          fallback={
            <Quiet>
              {locked() ? 'Approve this browser to see approvals' : 'Nothing waits on you'}
            </Quiet>
          }
        >
          <Show
            when={props.size === 'full'}
            fallback={<Figure value={rows().length} detail={rows()[0]!.title} />}
          >
            <LinkRows
              label="Needs you"
              items={rows().slice(0, ROWS)}
              to={(row) => row.to}
              title={(row) => row.title}
              detail={(row) => row.detail}
            />
            <Show when={rows().length > ROWS}>
              <p class="text-muted-foreground text-xs">{rows().length - ROWS} more</p>
            </Show>
          </Show>
        </Show>
      )}
    </WidgetCard>
  )
}

function Agents(props: WidgetProps) {
  return (
    <WidgetCard id="agents" to="/agents" reading={props.home.agents} now={props.home.now()}>
      {(agents) => {
        const availability = createMemo(() =>
          agentAvailability(
            agents().map(({ agent }) => agent),
            props.home.tasks.value()?.items ?? []
          )
        )
        const detail = () => {
          const { working, active } = availability()
          const names = (working.length ? working : active).map((agent) => agent.name).join(', ')
          if (!active.length) return 'No agents yet'
          return working.length ? `Working: ${names}` : names
        }
        return (
          <Figure
            value={availability().ready.length}
            of={
              availability().ready.length === availability().active.length
                ? undefined
                : availability().active.length
            }
            detail={detail()}
          />
        )
      }}
    </WidgetCard>
  )
}

function Machines(props: WidgetProps) {
  return (
    <WidgetCard id="machines" to="/machines" reading={props.home.machines} now={props.home.now()}>
      {(machines) => {
        const paired = () =>
          machines().filter(({ state }) => state === 'online' || state === 'offline')
        const online = () => paired().filter(({ state }) => state === 'online')
        return (
          <Show when={paired().length} fallback={<Quiet>No machines yet</Quiet>}>
            <Figure
              value={isOffline() ? paired().length : online().length}
              of={isOffline() ? undefined : paired().length}
              detail={
                isOffline()
                  ? 'Status unknown'
                  : online().length
                    ? `Online: ${online()
                        .map(({ name }) => name)
                        .join(', ')}`
                    : 'None is online'
              }
            />
          </Show>
        )
      }}
    </WidgetCard>
  )
}

function Schedules(props: WidgetProps) {
  const checks = createMemo(() => scheduledChecks(props.home.tasks.value()?.items ?? []))
  const to = () => (checks()[0] ? taskPath(checks()[0]!.task) : '/tasks')
  return (
    <WidgetCard id="schedules" to={to()} reading={props.home.tasks} now={props.home.now()}>
      {() => (
        <Show when={checks()[0]} fallback={<Quiet>Nothing scheduled</Quiet>}>
          {(next) => (
            <Show
              when={props.size === 'full'}
              fallback={
                <>
                  <p class="line-clamp-2 text-sm font-medium">{next().title}</p>
                  <p class="text-muted-foreground truncate text-xs">
                    {followUpWhen(next().dueAt, props.home.now())}
                  </p>
                </>
              }
            >
              <LinkRows
                label="Next scheduled"
                items={checks().slice(0, ROWS)}
                to={(check) => taskPath(check.task)}
                title={(check) => check.title}
                detail={(check) =>
                  `${followUpWhen(check.dueAt, props.home.now())} · ${check.task.title}`
                }
              />
            </Show>
          )}
        </Show>
      )}
    </WidgetCard>
  )
}

function Usage(props: WidgetProps) {
  return (
    <WidgetCard id="usage" to="/home/usage" reading={props.home.usage} now={props.home.now()}>
      {(usage) => {
        const rows = () => usage().machines.flatMap((machine) => machine.usage)
        const shown = () => {
          if (props.size === 'full') return rows().slice(0, ROWS)
          return [tightestUsage(usage().machines) ?? rows()[0]].flatMap((row) => row ?? [])
        }
        const old = () =>
          usage().machines.some((machine) => machine.status === 'stale' && machine.usage.length)
        return (
          <Show
            when={shown().length}
            fallback={
              <Quiet>
                {isOffline()
                  ? WHEN_BACK
                  : usage().locked
                    ? 'Approve this browser to see usage'
                    : 'No machine shared usage'}
              </Quiet>
            }
          >
            <div class="-mx-2 flex flex-col gap-1">
              <For each={shown()} keyed={(row) => row.id}>
                {(row) => <UsageBarRow {...row()} />}
              </For>
            </div>
            <p class="text-muted-foreground truncate text-xs">{old() ? 'Last known' : 'Left'}</p>
          </Show>
        )
      }}
    </WidgetCard>
  )
}

function Recent(props: WidgetProps) {
  return (
    <WidgetCard id="recent" to="/agents" reading={props.home.recent} now={props.home.now()}>
      {(conversations) => (
        <Show when={conversations().length} fallback={<Quiet>No conversations yet</Quiet>}>
          <LinkRows
            label="Recent conversations"
            items={conversations().slice(0, props.size === 'full' ? ROWS : 1)}
            to={conversationPath}
            title={(conversation) => conversation.title}
            detail={(conversation) =>
              [conversation.workspaceName, seenAgo(conversation.updatedAt, props.home.now())]
                .filter(Boolean)
                .join(' · ')
            }
          />
        </Show>
      )}
    </WidgetCard>
  )
}

const BODY: Record<RemoteWidgetId, (props: WidgetProps) => JSX.Element> = {
  briefing: Briefing,
  tasks: Tasks,
  'needs-you': NeedsYou,
  agents: Agents,
  machines: Machines,
  schedules: Schedules,
  usage: Usage,
  recent: Recent,
}
