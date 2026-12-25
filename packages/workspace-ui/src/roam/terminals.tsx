import { notifyError, notifyWarning } from '@adea-ai/app-ui/lib/notify'
import { windowTitleDetail } from '@adea-ai/dev-view/terminal-title'
import type { RoamConnection, RoamError } from '@adea-ai/types/roam/core'
import type {
  RoamKeptTerminal,
  RoamTerminal,
  RoamTerminalAccess,
  RoamTerminalOps,
} from '@adea-ai/types/roam/terminals'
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@adea-ai/ui/components/ui/popover'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Tabs, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Activity, Plus, X } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  flush,
  For,
  Loading,
  Match,
  Show,
  Switch,
  untrack,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import { keepFocus } from './keep-place'
import { roamActionFailed, roamProblem } from './roam-problem'
import { roamTerminalConnect } from './terminal-stream'

const TerminalPane = lazy(() =>
  import('@adea-ai/dev-view/terminal').then((module) => ({ default: module.TerminalPane }))
)

type Roam = RoamConnection<RoamTerminalOps>
type Listed = RoamTerminalOps['terminals.watch']['event']
type Stopping = Readonly<{ program: string; stop(): Promise<unknown> }>

/** The size a terminal starts at. The view that shows it fits it at once. */
const START_SIZE = { cols: 80, rows: 24 }

function terminalName(row: Pick<RoamTerminal, 'name' | 'title' | 'number'>): string {
  return row.name || (windowTitleDetail(row.title, []) ?? `Terminal ${row.number}`)
}

function folderName(folder: string | undefined): string {
  return folder?.split(/[\\/]/).findLast(Boolean) ?? 'Terminal'
}

function endedText(exitCode: number | null): string {
  return exitCode === null ? 'Ended' : `Ended with code ${exitCode}`
}

function AttachedTerminal(props: { roam: Roam; session: string; row: RoamTerminal }) {
  const [access, setAccess] = createSignal<RoamTerminalAccess>(untrack(() => props.row.access))
  const [grid, setGrid] = createSignal<Readonly<{ cols: number; rows: number }>>()
  const [ended, setEnded] = createSignal(untrack(() => props.row.run.kind === 'ended'))
  const [failure, setFailure] = createSignal<RoamError>()
  const named = untrack(() => ({ session: props.session, terminal: props.row.terminal }))
  const roam = untrack(() => props.roam)
  const connect = roamTerminalConnect(roam, named, {
    onAccess: setAccess,
    onGrid: (size) => {
      setGrid(size)
      flush()
    },
    onEnded: () => setEnded(true),
    onInputLost: () =>
      notifyWarning('Your last keys may not have arrived', { key: 'roam-terminal-input' }),
    onFailed: setFailure,
  })
  return (
    <Show
      when={!failure()}
      fallback={
        <EmptyState
          title={roamProblem(failure(), 'Terminals').title}
          detail={roamProblem(failure(), 'Terminals').detail}
          {...(roamProblem(failure(), 'Terminals').retry
            ? { action: () => setFailure(undefined), actionLabel: 'Try again' }
            : {})}
        />
      }
    >
      <Loading fallback={<LoadingBar label="Loading terminal" />}>
        <TerminalPane
          connect={connect}
          fromSequence="0"
          started
          sessionTipsReady={false}
          ended={ended() || props.row.run.kind === 'ended'}
          resizeEnabled={access() === 'use'}
          {...(grid() ? { hostGrid: grid()! } : {})}
          onHostColors={(colors) => {
            // Colours are a matter of looks, and a person who only watches may not set them.
            if (untrack(access) === 'use') {
              void roam.call('terminals.theme', { ...named, ...colors }).catch(() => {})
            }
          }}
          worktreeLabel={terminalName(props.row)}
        />
      </Loading>
    </Show>
  )
}

/** Everything Roam still runs on one machine, of any chat, so a terminal whose chat is gone can be
 * stopped. Roam answers the same for each place that has the machine; the session is one. */
function MachineTerminals(props: {
  roam: Roam
  session: string
  machine: string
  onStop(stopping: Stopping): void
}) {
  const [kept, setKept] = createSignal<readonly RoamKeptTerminal[]>()
  const [failure, setFailure] = createSignal<RoamError>()
  createEffect(
    () => ({ roam: props.roam, workspace: props.session, machine: props.machine }),
    ({ roam, ...place }) =>
      roam.watch('terminals.watchMachine', place, {
        onEvent: (event) => setKept(event.terminals),
        onEnd: (error) => error && setFailure(error),
      })
  )
  const running = createMemo(() => kept()?.filter((each) => each.exitCode === null))
  return (
    <Switch>
      <Match when={failure()}>
        {(error) => (
          <p class="text-sm text-muted-foreground">{roamProblem(error(), 'Terminals').title}</p>
        )}
      </Match>
      <Match when={!running()}>
        <LoadingBar label="Loading running terminals" />
      </Match>
      <Match when={running()?.length === 0}>
        <p class="text-sm text-muted-foreground">No terminal is running.</p>
      </Match>
      <Match when={running()}>
        {(rows) => (
          <ul class="flex max-h-72 flex-col gap-1 overflow-y-auto">
            <For each={rows()} keyed={(row) => row.kept}>
              {(row) => {
                const name = () => row().name || folderName(row().folder)
                const lost = () => {
                  const { owner } = row()
                  return owner.kind === 'lost' || !owner.live
                }
                return (
                  <li class="flex min-w-0 items-center gap-2">
                    <span class="min-w-0 flex-1 truncate text-sm" title={row().folder}>
                      {name()}
                    </span>
                    <Show when={lost()}>
                      <Badge size="sm" variant="warning">
                        No chat
                      </Badge>
                    </Show>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Stop ${name()}`}
                      onClick={() =>
                        props.onStop({
                          program: name(),
                          stop: () =>
                            props.roam.call('terminals.killOnMachine', {
                              workspace: props.session,
                              machine: props.machine,
                              kept: row().kept,
                            }),
                        })
                      }
                    >
                      Stop
                    </Button>
                  </li>
                )
              }}
            </For>
          </ul>
        )}
      </Match>
    </Switch>
  )
}

/** A Roam session's terminals. They keep running when this view, the app or Roam closes. */
export function RoamTerminals(props: { roam: Roam; session: string }) {
  const [listed, setListed] = createSignal<Listed>()
  const [failure, setFailure] = createSignal<RoamError>()
  const [attempt, setAttempt] = createSignal(0)
  const [selected, setSelected] = createSignal<string>()
  const [opening, setOpening] = createSignal(false)
  const [stopping, setStopping] = createSignal<Stopping>()

  createEffect(
    () => ({ roam: props.roam, session: props.session, attempt: attempt() }),
    ({ roam, session }) => {
      setFailure(undefined)
      return roam.watch(
        'terminals.watch',
        { session },
        { onEvent: setListed, onEnd: (error) => error && setFailure(error) }
      )
    }
  )
  const rows = createMemo(() =>
    (listed()?.terminals ?? []).toSorted((first, second) => first.number - second.number)
  )
  const shown = createMemo(() => rows().find((row) => row.terminal === selected()) ?? rows()[0])
  const shownId = createMemo(() => shown()?.terminal)
  const usable = createMemo(() =>
    (listed()?.machines ?? []).filter((each) => each.access === 'use')
  )
  /** The machine whose running terminals the person can list: the shown one's, else the chat's. */
  const machine = createMemo(() => {
    const id = shown()?.location.machine ?? listed()?.place?.machine
    return usable().find((each) => each.machine === id) ?? usable()[0]
  })

  const open = async (on?: string) => {
    if (opening()) return
    setOpening(true)
    try {
      const place = listed()?.place
      const target = on ?? place?.machine ?? usable()[0]?.machine
      const { terminal } = await props.roam.call('terminals.open', {
        session: props.session,
        ...(target && target !== place?.machine ? { at: { machine: target } } : {}),
        size: START_SIZE,
      })
      setSelected(terminal)
    } catch (error) {
      notifyError(roamActionFailed(error, 'The terminal was not opened'), { key: 'roam-terminal' })
    } finally {
      setOpening(false)
    }
  }
  const close = async (row: RoamTerminal) => {
    const named = { session: props.session, terminal: row.terminal }
    try {
      const answer = await props.roam.call('terminals.close', named)
      if (answer.kind === 'busy') {
        setStopping({
          program: answer.program,
          stop: () => props.roam.call('terminals.close', { ...named, force: true }),
        })
      }
    } catch (error) {
      notifyError(roamActionFailed(error, 'The terminal was not closed'), { key: 'roam-terminal' })
    }
  }
  const confirmStop = async () => {
    const asked = stopping()
    setStopping(undefined)
    if (!asked) return
    try {
      await asked.stop()
    } catch (error) {
      notifyError(roamActionFailed(error, `${asked.program} was not stopped`), {
        key: 'roam-terminal',
      })
    }
  }

  return (
    <section ref={keepFocus} class="flex h-full min-h-0 flex-col" aria-label="Terminals">
      <Switch>
        <Match when={failure()}>
          {(error) => {
            const problem = () => roamProblem(error(), 'Terminals')
            return (
              <EmptyState
                title={problem().title}
                detail={problem().detail}
                {...(problem().retry
                  ? { action: () => setAttempt(attempt() + 1), actionLabel: 'Try again' }
                  : {})}
              />
            )
          }}
        </Match>
        <Match when={!listed()}>
          <LoadingBar label="Loading terminals" />
        </Match>
        <Match when={listed()}>
          <div class="flex min-w-0 items-center gap-1 border-b border-border px-2 py-1">
            <Show when={rows().length > 0} fallback={<span class="flex-1" />}>
              <Tabs class="min-w-0 flex-1" value={shownId()} onChange={setSelected}>
                <TabsList scrollable aria-label="Terminals">
                  <For each={rows()} keyed={(row) => row.terminal}>
                    {(row) => (
                      <TabsTrigger value={row().terminal}>
                        <span class="max-w-40 truncate" title={terminalName(row())}>
                          {terminalName(row())}
                        </span>
                      </TabsTrigger>
                    )}
                  </For>
                </TabsList>
              </Tabs>
            </Show>
            <Show when={shown()}>
              {(row) => (
                <>
                  <Switch>
                    <Match when={row().run.kind === 'ended' && row().run}>
                      {(run) => (
                        <Badge size="sm" variant="secondary">
                          {endedText((run() as { exitCode: number | null }).exitCode)}
                        </Badge>
                      )}
                    </Match>
                    <Match when={!row().reachable}>
                      <Badge size="sm" variant="warning">
                        Machine offline
                      </Badge>
                    </Match>
                    <Match when={row().access === 'watch'}>
                      <Badge size="sm" variant="secondary">
                        Watching
                      </Badge>
                    </Match>
                  </Switch>
                  <Show when={row().access === 'use'}>
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      tooltip="Close this terminal and end its program"
                      aria-label={`Close ${terminalName(row())}`}
                      onClick={() => void close(row())}
                    >
                      <X aria-hidden="true" />
                    </ActionButton>
                  </Show>
                </>
              )}
            </Show>
            <Show when={machine()}>
              {(on) => (
                <Popover placement="bottom-end">
                  <PopoverTrigger
                    as={ActionButton}
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    tooltip={`Everything running on ${on().name}`}
                    aria-label={`Running on ${on().name}`}
                  >
                    <Activity aria-hidden="true" />
                  </PopoverTrigger>
                  <PopoverContent hideArrow>
                    <PopoverTitle>{`Running on ${on().name}`}</PopoverTitle>
                    <div class="px-2 pb-2">
                      <MachineTerminals
                        roam={props.roam}
                        session={props.session}
                        machine={on().machine}
                        onStop={setStopping}
                      />
                    </div>
                  </PopoverContent>
                </Popover>
              )}
            </Show>
            <Show when={usable().length > 1}>
              <DropdownMenu placement="bottom-end">
                <DropdownMenuTrigger
                  as={ActionButton}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  tooltip="New terminal"
                  aria-label="New terminal"
                  disabled={opening()}
                >
                  <Plus aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent hideArrow>
                  <For each={usable()} keyed={(each) => each.machine}>
                    {(each) => (
                      <DropdownMenuItem onSelect={() => void open(each().machine)}>
                        <span
                          class="min-w-0 truncate"
                          title={each().name}
                        >{`On ${each().name}`}</span>
                      </DropdownMenuItem>
                    )}
                  </For>
                </DropdownMenuContent>
              </DropdownMenu>
            </Show>
            <Show when={usable().length === 1}>
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-sm"
                tooltip="New terminal"
                aria-label="New terminal"
                disabled={opening()}
                onClick={() => void open()}
              >
                <Plus aria-hidden="true" />
              </ActionButton>
            </Show>
          </div>
          <Show
            when={shownId()}
            keyed
            fallback={
              <EmptyState
                title="No terminals"
                detail={
                  usable().length > 0
                    ? 'A terminal keeps running when you close ADEA.'
                    : "You can't open one here. Ask for access to this chat's machine."
                }
                {...(usable().length > 0
                  ? { action: () => void open(), actionLabel: 'New terminal' }
                  : {})}
              />
            }
          >
            {(id) => (
              <div class="flex min-h-0 flex-1 flex-col" data-roam-terminal={id}>
                <AttachedTerminal roam={props.roam} session={props.session} row={shown()!} />
              </div>
            )}
          </Show>
        </Match>
      </Switch>
      <AlertDialog open={stopping() !== undefined} onOpenChange={(next) => !next && setStopping()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Stop ${stopping()?.program ?? ''}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              It is still running. Anything it has not saved is lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline">
              Keep running
            </AlertDialogCancel>
            <AlertDialogAction
              as={Button}
              type="button"
              variant="destructive"
              onClick={() => void confirmStop()}
            >
              Stop
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
