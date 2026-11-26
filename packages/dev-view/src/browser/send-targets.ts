/*
 * The receivers on the page that "Send to chat" can reach, read from the same markers "Add to
 * agent" uses: a chat composer marks itself `data-insert-text` and, when its tray takes files,
 * `data-insert-files`; a terminal pane marks itself `data-insert-text`. Which one is used is
 * `chooseSendTarget`'s rule; this module only finds them and remembers when each was last used.
 */
import { dispatchInsertFiles, dispatchInsertText, type InsertedFile } from '../insert-text'
import type { SendTargetCandidate } from './send-target-model'

export type SendTarget = SendTargetCandidate & Readonly<{ element: HTMLElement }>

const lastUsed = new WeakMap<Element, number>()
let tracking = 0
const track = (event: Event) => {
  const receiver = (event.target as Element | null)?.closest?.('[data-insert-text]')
  if (receiver) lastUsed.set(receiver, Date.now())
}

/** Starts remembering which receiver the person works in; returns the stop. */
export function trackSendTargets(root: Document = document): () => void {
  if (tracking === 0) root.addEventListener('focusin', track, true)
  tracking += 1
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    tracking -= 1
    if (tracking === 0) root.removeEventListener('focusin', track, true)
  }
}

function visible(element: HTMLElement): boolean {
  return element.closest('[inert]') === null && element.getClientRects().length > 0
}

function paneLabel(element: HTMLElement, index: number): string {
  const pane = element.closest<HTMLElement>('[data-pane-id]')
  const title = pane?.querySelector<HTMLElement>('.dev-center-pane-label')?.title?.trim()
  return title || `Terminal ${index + 1}`
}

/** Every receiver on screen, in page order. */
export function findSendTargets(scope: ParentNode = document): SendTarget[] {
  const active = typeof document === 'undefined' ? null : document.activeElement
  let terminals = 0
  const targets: SendTarget[] = []
  for (const element of scope.querySelectorAll<HTMLElement>('[data-insert-text]')) {
    if (!visible(element)) continue
    const chat = element.hasAttribute('data-chat-composer')
    const pane = element.closest<HTMLElement>('[data-pane-id]')
    const focused =
      (active !== null && element.contains(active)) ||
      (!chat && pane?.hasAttribute('data-focused') === true)
    const lastUsedAt = lastUsed.get(element)
    targets.push({
      id: chat ? `chat:${targets.length}` : `terminal:${pane?.dataset.paneId ?? targets.length}`,
      kind: chat ? 'chat' : 'terminal',
      label: chat ? 'Chat' : paneLabel(element, terminals),
      takesFiles: chat && element.hasAttribute('data-insert-files'),
      focused,
      ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
      element,
    })
    if (!chat) terminals += 1
  }
  return targets
}

export type Delivery = Readonly<{ files: readonly InsertedFile[]; text: string }>

/**
 * Hands the content over: files to a chat, the text alone to a terminal. Resolves with
 * undefined when it was taken, or the words for why not.
 */
export async function deliverToTarget(
  target: SendTarget,
  delivery: Delivery
): Promise<string | undefined> {
  if (target.kind === 'chat' && target.takesFiles) {
    const result = await dispatchInsertFiles(target.element, delivery.files)
    return result === false ? 'This chat cannot take files.' : result
  }
  if (!delivery.text) return 'A terminal takes only text.'
  return dispatchInsertText(target.element, `${delivery.text}\n`)
    ? undefined
    : 'The terminal is not taking input.'
}

/** A file from bytes the pane already holds. */
export function bytesFile(name: string, bytes: Uint8Array): InsertedFile {
  const copy = new Uint8Array(bytes)
  return {
    name,
    size: copy.byteLength,
    arrayBuffer: async () => copy.buffer.slice(0) as ArrayBuffer,
  }
}

/** A text file. */
export function textFile(name: string, text: string): InsertedFile {
  return bytesFile(name, new TextEncoder().encode(text))
}
