/** HTML widgets, as the bridge's `widgets.*` operations carry them (plugins roam-bridge/ops/widgets.ts). */

import type { RoamCaller } from './canvas'

export type WidgetRow = Readonly<{ widget: string; name: string; from: string | null }>
export type WidgetErrorKind = 'console' | 'uncaught' | 'blocked'
export type WidgetErrorReport = Readonly<{ kind: WidgetErrorKind; text: string }>

/** The widget's own data, one object shared by everyone who has it open and kept across versions. */
export type WidgetSharedState = Readonly<{
  value: Readonly<Record<string, unknown>>
  revision: number
}>

/** One open frame of a widget, with the live value it set last. */
export type WidgetPresence = Readonly<{
  frame: string
  by: RoamCaller
  name: string
  version: number
  since: number
  visible: boolean
  value: unknown
}>

export type WidgetEvent =
  | Readonly<{ kind: 'newest'; newest: Readonly<{ version: number; writtenAt: number }> }>
  | Readonly<{ kind: 'state'; state: WidgetSharedState }>
  | Readonly<{ kind: 'present'; present: readonly WidgetPresence[] }>
  | Readonly<{
      kind: 'errors'
      errors: Readonly<{
        version: number
        errors: readonly (WidgetErrorReport & Readonly<{ at: number; name: string }>)[]
      }>
    }>
  /** `live` is false while Roam is away: what is shown is the last known state. */
  | Readonly<{ kind: 'access'; live: boolean; write: boolean }>

/** Code an agent asks this frame to run. */
export type WidgetAsk = Readonly<{ id: string; code: string }>
export type WidgetAnswer =
  | Readonly<{ id: string; ok: true; json?: string }>
  | Readonly<{ id: string; ok: false; error: string }>
export type WidgetFrameEvent =
  | Readonly<{ kind: 'asks'; asks: readonly WidgetAsk[] }>
  | Readonly<{ kind: 'access'; live: boolean }>

type Widget = { workspace: string; widget: string }
type Frame = Widget & { version: number; frame: string }

export interface RoamWidgetOps {
  'widgets.watchWidgets': {
    mode: 'watch'
    input: { workspace: string }
    event: readonly WidgetRow[]
  }
  'widgets.watchWidget': { mode: 'watch'; input: Widget; event: WidgetEvent }
  'widgets.watchFrame': { mode: 'watch'; input: Frame; event: WidgetFrameEvent }
  'widgets.create': {
    mode: 'call'
    input: { workspace: string; name: string; html: string }
    output: { widget: string }
  }
  /** Untrusted HTML: it may only run in the locked-down frame (workspace-ui roam/widget-frame.ts). */
  'widgets.page': {
    mode: 'call'
    input: Widget & { version?: number }
    output: { version: number; html: string }
  }
  'widgets.changeState': {
    mode: 'call'
    input: Widget & { ops: readonly unknown[] }
    output: { revision: number }
  }
  'widgets.report': {
    mode: 'call'
    input: Widget & { version: number; errors: readonly WidgetErrorReport[] }
    output: null
  }
  'widgets.seen': {
    mode: 'call'
    input: Frame & { seen: { width: number; height: number; visible: boolean } }
    output: null
  }
  'widgets.present': { mode: 'call'; input: Frame & { json: string }; output: null }
  'widgets.answer': { mode: 'call'; input: Frame & { answer: WidgetAnswer }; output: null }
  'widgets.closed': { mode: 'call'; input: Frame; output: null }
  /** Starts an agent run: refused unless the person's own account pays. */
  'widgets.send': {
    mode: 'call'
    input: Widget & { version: number; json: string; requestId: string }
    output: null
  }
}
