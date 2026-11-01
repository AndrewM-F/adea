// The terminal list a subscriber keeps, rebuilt from `events.subscribe`'s
// snapshot and updated by the apply rules of schema/README.md ("Events").
import type { CoreEvent, CoreTerminal } from './types'

export type TerminalMirror = ReadonlyMap<string, CoreTerminal>

export function mirrorFromSnapshot(terminals: readonly CoreTerminal[]): TerminalMirror {
  return new Map(terminals.map((terminal) => [terminal.address, terminal]))
}

/** Applies one event; an event for a terminal the mirror does not hold is ignored. */
export function applyEvent(mirror: TerminalMirror, event: CoreEvent): TerminalMirror {
  const next = new Map(mirror)
  const current = next.get(event.terminal)
  switch (event.type) {
    case 'created':
    case 'restarted':
      next.set(event.terminal, event.data)
      return next
    case 'removed':
      next.delete(event.terminal)
      return next
  }
  if (!current) return mirror
  switch (event.type) {
    case 'lost': {
      const { pid: _pid, foreground: _foreground, ...kept } = current
      next.set(event.terminal, {
        ...kept,
        reason: event.data.reason,
        exit_code: event.data.exit_code,
        signal: event.data.signal,
        finished_ms: null,
      })
      return next
    }
    case 'finished': {
      const { foreground: _foreground, ...kept } = current
      next.set(event.terminal, {
        ...kept,
        state: 'finished',
        reason: event.data.reason,
        exit_code: event.data.exit_code,
        signal: event.data.signal,
        finished_ms: event.data.finished_ms,
      })
      return next
    }
    case 'keep':
      next.set(event.terminal, { ...current, keep: event.data.keep })
      return next
    case 'status':
      next.set(event.terminal, {
        ...current,
        status: event.data.status,
        reported: event.data.reported,
      })
      return next
    case 'turn':
      next.set(event.terminal, { ...current, turn: event.data.turn })
      return next
    case 'title':
      next.set(event.terminal, { ...current, title: event.data.title })
      return next
    case 'labels': {
      if (event.data.record) next.set(event.terminal, event.data.record)
      else next.set(event.terminal, { ...current, labels: event.data.labels })
      return next
    }
    case 'size':
      next.set(event.terminal, { ...current, cols: event.data.cols, rows: event.data.rows })
      return next
    case 'foreground': {
      const { foreground: _foreground, ...kept } = current
      next.set(event.terminal, event.data ? { ...kept, foreground: event.data } : kept)
      return next
    }
  }
}
