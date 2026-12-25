/**
 * One running widget: between the locked-down frame it runs in (widget-frame.ts) and Roam. The
 * frame's messages are untrusted; what they may cause is limited here. A widget never starts an
 * agent run by itself: what it wants to send waits for the person.
 */
import { type RoamConnection, RoamError } from '@adea-ai/types/roam/core'
import type {
  RoamWidgetOps,
  WidgetAsk,
  WidgetErrorReport,
  WidgetEvent,
  WidgetPresence,
} from '@adea-ai/types/roam/widgets'

import {
  isHolderReady,
  speaksWidgetChannel,
  WIDGET_CHANNEL,
  widgetLoad,
  widgetMessage,
} from './widget-frame'
import { WIDGET_STATE_MODULE } from './widget-state-module'

/** Errors kept per version: Roam's own limit. */
const ERRORS_MAX = 20
/** Changes on their way at once; a widget in a loop is refused past it. */
const CHANGES_MAX = 32

export type WidgetPhase = 'loading' | 'running' | 'unsupported' | 'failed'
/** A value the widget asks to send to the agent. */
export type WidgetSendRequest = Readonly<{ id: string; json: string }>

export type WidgetSession = Readonly<{
  /** A message event of the holder frame. */
  received(data: unknown): void
  /** An event of the widget's watch, so the frame shows the shared state and who is here. */
  event(event: WidgetEvent): void
  seen(size: Readonly<{ width: number; height: number; visible: boolean }>): void
  answerSend(id: string, allowed: boolean): Promise<void>
  stop(): void
}>

/** Presence, size and reports are told on a best effort: the next one replaces a lost one. */
const lossy = (sent: Promise<unknown>) => void sent.catch(() => {})

export function createWidgetSession(options: {
  roam: RoamConnection<RoamWidgetOps>
  workspace: string
  widget: string
  name: string
  version: number
  frame: string
  /** Posts to the holder frame. */
  post(message: unknown): void
  onPhase(phase: WidgetPhase): void
  onSendRequest(request: WidgetSendRequest | undefined): void
  onRevoked(): void
}): WidgetSession {
  const { roam, workspace, widget, version, frame } = options
  const at = { workspace, widget }
  const link = { ...at, version, frame }
  let stopped = false
  let page: string | undefined
  let holderReady = false
  let listening = false
  let changing = 0
  let shownPresence: string | undefined
  let presenceJson: string | undefined
  let claimed = false
  let asking: WidgetSendRequest | undefined
  const events = new Map<'state' | 'present', WidgetEvent>()
  const asked = new Set<string>()
  let pendingAsks: readonly WidgetAsk[] = []
  const reported = new Set<string>()

  const tell = (message: object) => options.post({ channel: WIDGET_CHANNEL, ...message })
  const load = () => {
    if (page !== undefined && holderReady && !stopped) options.post(widgetLoad(page, options.name))
  }

  void roam.call('widgets.page', { ...at, version }).then(
    ({ html }) => {
      if (stopped) return
      if (!speaksWidgetChannel(html)) return options.onPhase('unsupported')
      page = html
      load()
    },
    (error: unknown) => {
      if (stopped) return
      if (error instanceof RoamError && error.code === 'forbidden') options.onRevoked()
      else options.onPhase('failed')
    }
  )

  const people = (present: readonly WidgetPresence[]) =>
    present.map((one) => ({
      frame: one.frame,
      name: one.name,
      person: one.by.kind === 'person' ? one.by.person : undefined,
      me: one.frame === frame,
      since: one.since,
      visible: one.visible,
      value: one.value,
    }))
  const show = (event: WidgetEvent) => {
    if (event.kind === 'state') tell({ kind: 'state', ...event.state })
    if (event.kind === 'present') {
      const message = { kind: 'presence', people: people(event.present) }
      const next = JSON.stringify(message)
      if (next === shownPresence) return
      shownPresence = next
      tell(message)
    }
  }

  const stopFrame = roam.watch('widgets.watchFrame', link, {
    onEvent(event) {
      if (event.kind === 'access') {
        // Roam forgot this frame while it was away: it is told again with the next size.
        if (!event.live) claimed = false
        return
      }
      if (!listening) return void (pendingAsks = event.asks)
      runAsks(event.asks)
    },
    onEnd(error) {
      if (!stopped && error?.code === 'forbidden') options.onRevoked()
    },
  })

  const runAsks = (asks: readonly WidgetAsk[]) => {
    for (const { id, code } of asks) {
      if (asked.has(id)) continue
      asked.add(id)
      tell({ kind: 'run', id, code })
    }
  }

  const change = async (id: string, ops: readonly unknown[]) => {
    if (changing >= CHANGES_MAX)
      return tell({ kind: 'changed', id, ok: false, error: 'Too many changes at once' })
    changing += 1
    try {
      const { revision } = await roam.call('widgets.changeState', { ...at, ops })
      if (!stopped) tell({ kind: 'changed', id, ok: true, revision })
    } catch {
      if (!stopped) tell({ kind: 'changed', id, ok: false, error: 'The change was not saved' })
    } finally {
      changing -= 1
    }
  }
  const report = (error: WidgetErrorReport) => {
    const key = `${error.kind}:${error.text}`
    if (reported.size >= ERRORS_MAX || reported.has(key)) return
    reported.add(key)
    lossy(roam.call('widgets.report', { ...at, version, errors: [error] }))
  }
  const refuseSend = (id: string, error: string) => tell({ kind: 'sent', id, ok: false, error })

  return {
    received(data) {
      if (stopped) return
      if (isHolderReady(data)) {
        if (holderReady) return
        holderReady = true
        return load()
      }
      const message = widgetMessage(data)
      if (!message) return
      switch (message.kind) {
        case 'ready':
          if (listening) return
          listening = true
          tell({ kind: 'state-module', code: WIDGET_STATE_MODULE })
          for (const event of events.values()) show(event)
          runAsks(pendingAsks)
          return options.onPhase('running')
        case 'change':
          return void change(message.id, message.ops)
        case 'error':
          return report(message.report)
        case 'answer':
          if (asked.has(message.answer.id))
            lossy(roam.call('widgets.answer', { ...link, answer: message.answer }))
          return
        case 'presence':
          presenceJson = message.json
          if (claimed) lossy(roam.call('widgets.present', { ...link, json: message.json }))
          return
        case 'send':
          if (asking) return refuseSend(message.id, 'Another send is waiting for an answer')
          asking = { id: message.id, json: message.json }
          return options.onSendRequest(asking)
      }
    },
    event(event) {
      if (event.kind !== 'state' && event.kind !== 'present') return
      events.set(event.kind, event)
      if (listening && !stopped) show(event)
    },
    seen(seen) {
      if (stopped) return
      lossy(
        roam.call('widgets.seen', { ...link, seen }).then(() => {
          if (claimed || stopped) return
          claimed = true
          if (presenceJson !== undefined)
            lossy(roam.call('widgets.present', { ...link, json: presenceJson }))
        })
      )
    },
    async answerSend(id, allowed) {
      if (asking?.id !== id) return
      const { json } = asking
      asking = undefined
      options.onSendRequest(undefined)
      if (!allowed) return refuseSend(id, 'The person did not send it')
      try {
        await roam.call('widgets.send', { ...at, version, json, requestId: `${frame}-${id}` })
        if (!stopped) tell({ kind: 'sent', id, ok: true })
      } catch (error) {
        if (!stopped) refuseSend(id, 'It was not sent')
        throw error
      }
    },
    stop() {
      if (stopped) return
      stopped = true
      stopFrame()
      lossy(roam.call('widgets.closed', link))
    },
  }
}
