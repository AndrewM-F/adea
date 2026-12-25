import type { TerminalPaneProps } from '@adea-ai/dev-view/terminal'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamTerminalAccess, RoamTerminalOps } from '@adea-ai/types/roam/terminals'

type Connect = TerminalPaneProps['connect']
type Socket = ReturnType<Connect>
type Size = Readonly<{ cols: number; rows: number }>

/** 66,000 bytes are the 88,000 base64 characters one input call may carry. */
const INPUT_BYTES = 66_000
const HEARTBEAT_MS = 15_000
const ACK_RETRY_MS = 500
const GENERATION = 1
/** Clears the grid, its scrollback and its modes before a snapshot draws the whole screen. */
const RESET = Uint8Array.of(0x1b, 0x63)

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let at = 0; at < bytes.length; at += 8192) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 8192))
  }
  return btoa(binary)
}

function joined(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0
  for (const part of parts) {
    bytes.set(part, at)
    at += part.length
  }
  return bytes
}

export type RoamTerminalStreamEvents = Readonly<{
  onAccess(access: RoamTerminalAccess): void
  /** The size to draw the grid at; undefined while this view sets the size itself. Applied before
   * it returns, because the bytes that follow are drawn at it. */
  onGrid(size: Size | undefined): void
  /** Its program ended, or the terminal was closed (no exit code either way). */
  onEnded(exitCode: number | null): void
  /** Typed keys may not have arrived. They are not sent again. */
  onInputLost(): void
  /** The stream is over and will not come back. */
  onFailed(error: RoamError): void
}>

/**
 * Joins a Roam terminal to Adea's terminal pane: the pane keeps its renderer, reconnect and
 * acknowledgement rules, and this translates its frames to the `terminals.*` operations.
 */
export function roamTerminalConnect(
  roam: RoamConnection<RoamTerminalOps>,
  named: Readonly<{ session: string; terminal: string }>,
  events: RoamTerminalStreamEvents
): Connect {
  return (handlers, context) => {
    let closed = false
    // Replaced once the watch exists: its first events may come before that.
    let stopWatch: (() => void) | undefined
    let opened = false
    let attachment = ''
    let access: RoamTerminalAccess = 'watch'
    /** The current link's snapshot is drawn, so keys go to the screen the person sees. */
    let shown = false
    // The loops below wait between turns, and both can change meanwhile.
    const isLive = () => !closed
    const canType = () => shown && !closed
    let link = 0
    let received = 0
    let sequence = BigInt(context.fromSequence)
    let drive: number | null = null
    let terminalSize: Size | undefined
    let box: Size | undefined = context.size

    // Each attachment counts its links from 1, so a link alone does not tell whose bytes these are.
    type Drawn = Readonly<{ attachment: string; link: number; total: number }>
    const frames: { sequence: bigint; drawn: Drawn }[] = []
    let ackDue: Drawn | undefined
    const isCurrent = (drawn: Drawn) => drawn.attachment === attachment && drawn.link === link
    let acking = false
    let typed: Uint8Array[] = []
    let typing = false
    let resizing: Promise<void> | undefined
    let resizeDue = false
    let fitDue = false

    const stop = () => {
      closed = true
      clearInterval(heartbeat)
      stopWatch?.()
    }
    const dropTyped = () => {
      if (typed.length === 0) return
      typed = []
      events.onInputLost()
    }
    /** Lets the pane open a new stream, after its own growing wait. */
    const reopen = () => {
      if (closed) return
      stop()
      dropTyped()
      handlers.onClose()
    }
    const finish = () => {
      if (closed) return
      stop()
      handlers.onFrame({ type: 'close', code: 'normal' })
    }
    const fail = (error: RoamError) => {
      if (closed) return
      if (error.code === 'unavailable' || error.code === 'busy') return reopen()
      stop()
      events.onFailed(error)
      handlers.onFrame({
        type: 'error',
        error: {
          code: error.code === 'forbidden' ? 'permission_denied' : 'runtime_node_unavailable',
          retryable: false,
          message: error.code,
        },
      })
    }

    const heartbeat = setInterval(() => {
      handlers.onFrame({
        type: 'heartbeat',
        observedAt: new Date().toISOString(),
        throughSequence: '0',
      })
    }, HEARTBEAT_MS)

    const showGrid = () => {
      events.onGrid(access === 'use' && drive !== null ? undefined : terminalSize)
    }

    /** One resize at a time, always to the newest size. `fit` takes the size from another view. */
    const resize = (fit = false): Promise<void> => {
      resizeDue = true
      fitDue ||= fit
      resizing ??= runResizes()
      return resizing
    }
    const runResizes = async () => {
      await Promise.resolve()
      while (resizeDue && isLive()) {
        resizeDue = false
        const by = drive
        const wanted = by !== null || fitDue
        fitDue = false
        const same = box?.cols === terminalSize?.cols && box?.rows === terminalSize?.rows
        if (!box || !wanted || same || access !== 'use') continue
        const size = { cols: box.cols, rows: box.rows }
        try {
          await roam.call('terminals.resize', {
            ...named,
            ...size,
            ...(by === null ? {} : { drive: by }),
          })
        } catch {
          // The size is a matter of looks: a refused one leaves the terminal as it was.
        }
      }
      resizing = undefined
    }

    const flushTyped = async () => {
      if (typing) return
      typing = true
      try {
        while (typed.length > 0 && canType()) {
          // Whoever types sets the size, and the program must know it before the keys.
          if (drive === null) await resize(true)
          if (!canType()) break
          const all = joined(typed)
          typed = all.length > INPUT_BYTES ? [all.subarray(INPUT_BYTES)] : []
          await roam.call('terminals.input', {
            attachment,
            data: toBase64(all.subarray(0, INPUT_BYTES)),
          })
        }
      } catch {
        typed = []
        events.onInputLost()
      } finally {
        typing = false
      }
    }

    const flushAck = async () => {
      if (acking) return
      acking = true
      try {
        while (ackDue && isLive()) {
          const due = ackDue
          ackDue = undefined
          try {
            await roam.call('terminals.ack', due)
          } catch {
            // Totals only grow, so a newer one makes this good. Without one, output would stall.
            ackDue ??= due
            await new Promise((resolve) => setTimeout(resolve, ACK_RETRY_MS))
          }
          if (ackDue && !isCurrent(ackDue)) ackDue = undefined
        }
      } finally {
        acking = false
      }
    }

    const draw = (bytes: Uint8Array) => {
      frames.push({ sequence, drawn: { attachment, link, total: received } })
      handlers.onFrame({ type: 'data', sequence: String(sequence++), bytes })
    }

    const stopRoam = roam.watch('terminals.attach', named, {
      onEvent(event) {
        if (closed) return
        switch (event.type) {
          case 'attached':
            attachment = event.attachment
            access = event.access
            shown = false
            drive = null
            events.onAccess(access)
            return
          case 'snapshot': {
            const bytes = fromBase64(event.data)
            link = event.link
            received = bytes.length
            terminalSize = { cols: event.cols, rows: event.rows }
            showGrid()
            if (!opened) {
              opened = true
              handlers.onFrame({
                type: 'opened',
                protocol: 'terminal-bytes-v1',
                generation: context.generation ?? GENERATION,
                nextSequence: context.fromSequence,
              })
            }
            draw(joined([RESET, bytes]))
            shown = true
            if (drive !== null) void resize()
            void flushTyped()
            return
          }
          case 'output': {
            const bytes = fromBase64(event.data)
            if (event.link !== link || bytes.length === 0) return
            received += bytes.length
            draw(bytes)
            return
          }
          case 'size':
            terminalSize = { cols: event.cols, rows: event.rows }
            showGrid()
            // It can be the answer to an older resize, with this view's box changed again since.
            if (drive !== null) void resize()
            return
          case 'driving':
            drive = event.drive
            showGrid()
            void resize()
            return
          case 'reconnecting':
            reopen()
            return
          case 'ended':
            events.onEnded(event.exitCode)
            finish()
            return
          case 'gone':
            events.onEnded(null)
            finish()
        }
      },
      onEnd(error) {
        if (error) fail(error)
        else finish()
      },
    })
    stopWatch = stopRoam
    if (closed) stopRoam()

    const socket: Socket = {
      get open() {
        return !closed
      },
      get bufferedAmount() {
        return typed.reduce((total, part) => total + part.length, 0)
      },
      send(frame) {
        if (closed) return
        if (frame.type === 'input') {
          if (access !== 'use') return
          typed.push(frame.bytes)
          void flushTyped()
        } else if (frame.type === 'resize') {
          box = { cols: frame.cols, rows: frame.rows }
          if (drive !== null) void resize()
        } else if (frame.type === 'ack') {
          const through = BigInt(frame.throughSequence)
          let last: Drawn | undefined
          while (frames[0] && frames[0].sequence <= through) last = frames.shift()!.drawn
          if (!last || !isCurrent(last) || last.total === 0) return
          ackDue = last
          void flushAck()
        }
      },
      close() {
        if (closed) return
        stop()
        dropTyped()
      },
    }
    return socket
  }
}
