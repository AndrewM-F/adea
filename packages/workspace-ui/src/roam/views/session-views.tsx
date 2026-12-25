// A session's documents, boards and widgets beside its conversation, in the person's own
// arrangement. The pane grid knows places and links; what draws each kind of thing is named here.
import type { RoamCanvasOps } from '@adea-ai/types/roam/canvas'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamDocumentOps } from '@adea-ai/types/roam/documents'
import type { RoamPlaceOps } from '@adea-ai/types/roam/place'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import type { RoamAddress, RoamViewOps } from '@adea-ai/types/roam/views'
import type { RoamWidgetOps } from '@adea-ai/types/roam/widgets'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { createEffect, createMemo, Loading, Match, Show, Switch, untrack } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import type { RoamViewProps } from '../areas'
import { createRoamPerson } from '../person'
import { routeAddress, setRouteAddress, useRoamRoute } from '../route'
import { followRoamOp } from '../session-follow'
import { sameAddress, withRoamAddress } from './address'
import type { RenderRoamView } from './roam-pane'
import { RoamPaneGrid } from './roam-pane-grid'

const DocumentView = lazy(() =>
  import('../document-view').then((module) => ({ default: module.RoamDocumentView }))
)
const BoardView = lazy(() =>
  import('../board-view').then((module) => ({ default: module.BoardView }))
)
const WidgetView = lazy(() =>
  import('../widget-view').then((module) => ({ default: module.WidgetView }))
)

const DOCUMENT = 'pi.markdown-documents.document'
const BOARD = 'pi.canvas.board'
const WIDGET = 'pi.html-widgets.widget'
const SHOWN = new Set([DOCUMENT, BOARD, WIDGET])
const canShow = (kind: string) => SHOWN.has(kind)

type ViewsOps = RoamPlaceOps & RoamViewOps & RoamDocumentOps & RoamCanvasOps & RoamWidgetOps
const over = <Ops,>(roam: RoamConnection<ViewsOps>) => roam as unknown as RoamConnection<Ops>

/** The link to a view: the app's own address with the view in it. */
export function linkToView(address: RoamAddress): string {
  const url = new URL(window.location.href)
  url.search = withRoamAddress(url.search, address)
  return url.toString()
}

export function RoamSessionViews(props: RoamViewProps<ViewsOps>) {
  const route = useRoamRoute()
  const { person, failed, retry } = createRoamPerson(() => over<RoamPlaceOps>(props.roam))
  // The bridge refuses a run unless this person's own spending is counted and below their limit.
  const spend = followRoamOp(
    () => over<RoamSpendOps>(props.roam),
    'spend.watch',
    () => ({})
  )
  const mayRun = () => !spend.ended() && spend.value()?.state === 'open'
  // The address may still name another session's view, which is not this one's to show.
  // A memo: another part of the address changing must not bring the focus back to the view it names.
  const address = createMemo(
    () => {
      const named = routeAddress(route())
      return named?.workspace === props.session ? named : undefined
    },
    { equals: sameAddress }
  )
  // Closed, or another session shown: the address must not go on naming what is no longer open.
  // A memo: the same session told again is no change, and must not count as closing.
  const shownSession = createMemo(() => props.session)
  createEffect(shownSession, (session) => () => {
    const now = untrack(route)
    if (routeAddress(now)?.workspace === session) setRouteAddress(now, undefined, { replace: true })
  })

  const render: RenderRoamView = (view, pane) => {
    const { address: at, location } = untrack(view)
    const { thing } = at
    const name = () => view().location.thing?.name || 'Untitled'
    if (!thing) return undefined
    const body = () => {
      switch (location.thing?.kind) {
        case DOCUMENT:
          return (
            <DocumentView
              connection={over<RoamDocumentOps>(props.roam)}
              at={{ workspace: at.workspace, document: thing }}
              name={name()}
              mayComment
              onBack={pane.onBack}
            />
          )
        case BOARD:
          return (
            <BoardView
              roam={over<RoamCanvasOps>(props.roam)}
              workspace={at.workspace}
              board={thing}
              name={name()}
              person={person() ?? ''}
              agentRuns={mayRun()}
            />
          )
        case WIDGET:
          return (
            <WidgetView
              roam={over<RoamWidgetOps>(props.roam)}
              workspace={at.workspace}
              widget={thing}
              name={name()}
              agentRuns={mayRun()}
            />
          )
        default:
          return undefined
      }
    }
    const shown = body()
    return shown && <Loading fallback={<LoadingBar label={`Opening ${name()}`} />}>{shown}</Loading>
  }

  return (
    <Switch fallback={<LoadingBar label="Opening the views" />}>
      <Match when={failed()}>
        <EmptyState
          class="h-full"
          headingLevel={3}
          title="The views did not open"
          detail="The connection to this computer’s sessions was lost."
          action={retry}
        />
      </Match>
      <Match when={person()}>
        {(id) => (
          <Show when={props.session} keyed>
            {(session) => (
              <RoamPaneGrid
                roam={over<RoamViewOps>(props.roam)}
                person={id()}
                workspace={session}
                address={address()}
                onNavigate={(next, options) => setRouteAddress(route(), next, options)}
                linkTo={route() ? linkToView : undefined}
                canShow={canShow}
                render={render}
              />
            )}
          </Show>
        )}
      </Match>
    </Switch>
  )
}
