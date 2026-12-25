/** What a session shares beside its conversation: boards, widgets and private previews. */
import type { RoamCanvasOps } from '@adea-ai/types/roam/canvas'
import type { RoamConnection, RoamError } from '@adea-ai/types/roam/core'
import type { RoamPortsOps } from '@adea-ai/types/roam/ports'
import type { RoamWidgetOps } from '@adea-ai/types/roam/widgets'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ListRow } from '@adea-ai/ui/components/composites/list-row'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { AppWindow, ArrowLeft, LockKeyhole, PenTool, Plus } from '@lucide/solid'
import { createMemo, createSignal, For, onSettled, Show, type Accessor } from 'solid-js'

import { keepFocus } from './keep-place'
import { BoardView } from './board-view'
import { PortPreviews } from './port-previews'
import { roamNotice } from './roam-notice'
import { roamProblem } from './roam-problem'
import { WidgetView } from './widget-view'

export type RoamSharedOps = RoamCanvasOps & RoamWidgetOps & RoamPortsOps
type Row = Readonly<{ id: string; name: string }>
type Tab = 'boards' | 'widgets' | 'previews'

export type RoamSharedContentProps = Readonly<{
  roam: RoamConnection<RoamSharedOps>
  /** The session's place in Roam. */
  workspace: string
  /** The signed-in person in Roam. */
  person: string
  /** Whether sending to the session's agent may start a run here: own-account chats only. */
  agentRuns: boolean
  openPreview(url: string): void
}>

export function RoamSharedContent(props: RoamSharedContentProps) {
  const [tab, setTab] = createSignal<Tab>('boards')
  const [boards, setBoards] = createSignal<readonly Row[]>()
  const [widgets, setWidgets] = createSignal<readonly Row[]>()
  const [open, setOpen] = createSignal<Row & { kind: 'board' | 'widget' }>()
  const [creating, setCreating] = createSignal(false)
  const [ended, setEnded] = createSignal<
    Readonly<Partial<Record<'boards' | 'widgets', Readonly<{ error?: RoamError }>>>>
  >({})

  onSettled(() => {
    const at = { workspace: props.workspace }
    const stops = [
      props.roam.watch('canvas.watchBoards', at, {
        onEvent: (rows) => setBoards(rows.map(({ board, name }) => ({ id: board, name }))),
        onEnd: (error) => setEnded((before) => ({ ...before, boards: { error } })),
      }),
      props.roam.watch('widgets.watchWidgets', at, {
        onEvent: (rows) => setWidgets(rows.map(({ widget, name }) => ({ id: widget, name }))),
        onEnd: (error) => setEnded((before) => ({ ...before, widgets: { error } })),
      }),
    ]
    return () => {
      for (const stop of stops) stop()
    }
  })

  const create = async () => {
    const taken = new Set(boards()?.map(({ name }) => name))
    let name = 'Board'
    for (let count = 2; taken.has(name); count += 1) name = `Board ${count}`
    setCreating(true)
    try {
      const { board } = await props.roam.call('canvas.create', { workspace: props.workspace, name })
      setOpen({ id: board, name, kind: 'board' })
    } catch (error) {
      roamNotice('The board was not made.', error)
    } finally {
      setCreating(false)
    }
  }

  const listing = createMemo(() => ({
    boards: { rows: boards(), kind: 'board' as const },
    widgets: { rows: widgets(), kind: 'widget' as const },
  }))
  const list = (which: 'boards' | 'widgets', empty: () => ReturnType<typeof EmptyState>) => {
    const shown: Accessor<{ rows: readonly Row[] | undefined; kind: 'board' | 'widget' }> = () =>
      listing()[which]
    const problem = () => {
      const end = ended()[which]
      return end && roamProblem(end.error, which === 'boards' ? 'Boards' : 'Widgets')
    }
    return (
      <div class="relative min-h-0 flex-1 overflow-y-auto p-2">
        <Show
          when={shown().rows}
          fallback={
            <Show when={problem()} fallback={<LoadingBar label={`Reading the ${which}`} />}>
              {(why) => (
                <EmptyState
                  icon={<LockKeyhole aria-hidden="true" />}
                  title={why().title}
                  detail={why().detail}
                />
              )}
            </Show>
          }
        >
          {(rows) => (
            <For each={rows()} keyed={(row) => row.id} fallback={empty()}>
              {(row) => (
                <ListRow
                  class="w-full text-start"
                  title={row.name}
                  leading={
                    which === 'boards' ? (
                      <PenTool aria-hidden="true" />
                    ) : (
                      <AppWindow aria-hidden="true" />
                    )
                  }
                  onClick={() => setOpen({ ...row(), kind: shown().kind })}
                >
                  {row().name}
                </ListRow>
              )}
            </For>
          )}
        </Show>
      </div>
    )
  }

  return (
    <div ref={keepFocus} class="contents">
      <Show
        when={open()}
        keyed
        fallback={
          <Tabs
            class="flex h-full min-h-0 flex-col"
            value={tab()}
            onChange={(next) => setTab(next as Tab)}
          >
            <div class="flex flex-wrap items-center gap-x-2 border-b border-border px-2">
              <TabsList aria-label="Shared in this session">
                <TabsTrigger value="boards">Boards</TabsTrigger>
                <TabsTrigger value="widgets">Widgets</TabsTrigger>
                <TabsTrigger value="previews">Previews</TabsTrigger>
              </TabsList>
              <Show when={tab() === 'boards' && (boards()?.length ?? 0) > 0}>
                <Button
                  class="ms-auto"
                  variant="ghost"
                  size="sm"
                  disabled={creating()}
                  onClick={() => void create()}
                >
                  <Plus aria-hidden="true" /> New board
                </Button>
              </Show>
            </div>
            <TabsContent value="boards" class="flex min-h-0 flex-1 flex-col">
              {list('boards', () => (
                <EmptyState
                  icon={<PenTool aria-hidden="true" />}
                  title="No boards yet"
                  detail="Draw together with the people and agents in this session."
                  busy={creating()}
                  action={() => void create()}
                  actionLabel="New board"
                />
              ))}
            </TabsContent>
            <TabsContent value="widgets" class="flex min-h-0 flex-1 flex-col">
              {list('widgets', () => (
                <EmptyState
                  icon={<AppWindow aria-hidden="true" />}
                  title="No widgets yet"
                  detail="Ask the agent for a chart, a form or a small tool and it appears here."
                />
              ))}
            </TabsContent>
            <TabsContent value="previews" class="min-h-0 flex-1">
              <PortPreviews
                roam={props.roam}
                workspace={props.workspace}
                openPreview={props.openPreview}
              />
            </TabsContent>
          </Tabs>
        }
      >
        {(shown: Row & { kind: 'board' | 'widget' }) => (
          <div class="flex h-full min-h-0 flex-col">
            <div class="flex items-center gap-1 border-b border-border px-2 py-1">
              <ActionButton
                variant="ghost"
                size="icon-sm"
                tooltip="Back"
                aria-label="Back"
                onClick={() => setOpen(undefined)}
              >
                <ArrowLeft aria-hidden="true" />
              </ActionButton>
              <Heading as="h2" size="subsection" class="min-w-0">
                <span class="block truncate" title={shown.name}>
                  {shown.name}
                </span>
              </Heading>
            </div>
            <div class="min-h-0 flex-1">
              <Show
                when={shown.kind === 'board'}
                fallback={
                  <WidgetView
                    roam={props.roam}
                    workspace={props.workspace}
                    widget={shown.id}
                    name={shown.name}
                    agentRuns={props.agentRuns}
                  />
                }
              >
                <BoardView
                  roam={props.roam}
                  workspace={props.workspace}
                  board={shown.id}
                  name={shown.name}
                  person={props.person}
                  agentRuns={props.agentRuns}
                />
              </Show>
            </div>
          </div>
        )}
      </Show>
    </div>
  )
}
