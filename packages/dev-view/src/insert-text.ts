/*
 * "Add to agent": the Files pane hands a path to whatever the session is talking to, the chat
 * composer or the agent's terminal, without either knowing about the other. A receiver marks its
 * root with `data-insert-text` and takes the text from this event; the sender finds the receiver
 * in front of the person and dispatches it there. A row dragged out of the tree carries the same
 * text, so a drop on the composer or a terminal does the same thing.
 */

const INSERT_TEXT_EVENT = 'adea:insert-text'

/** The drag type a Files row sets beside text/plain, so a terminal takes only drops from the tree. */
export const AGENT_PATH_DRAG_TYPE = 'application/x-adea-path'

type InsertTextDetail = Readonly<{ text: string }>

/** How a path is mentioned to an agent: `@path`, quoted when it holds whitespace, then a space. */
export function agentPathMention(relativePath: string): string {
  const quoted = /\s/.test(relativePath) ? `"${relativePath.replaceAll('"', '\\"')}"` : relativePath
  return `@${quoted} `
}

/** Delivers text to a receiver. Returns whether one took it. */
export function dispatchInsertText(target: Element, text: string): boolean {
  const event = new CustomEvent<InsertTextDetail>(INSERT_TEXT_EVENT, {
    detail: { text },
    cancelable: true,
  })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

/** Registers a receiver on its root element; returns the cleanup. */
export function listenInsertText(element: HTMLElement, insert: (text: string) => void): () => void {
  const listener = (event: Event) => {
    const text = (event as CustomEvent<InsertTextDetail>).detail?.text
    if (typeof text !== 'string' || text.length === 0) return
    event.preventDefault()
    insert(text)
  }
  element.addEventListener(INSERT_TEXT_EVENT, listener)
  return () => element.removeEventListener(INSERT_TEXT_EVENT, listener)
}

/**
 * The receiver the person is looking at: inside `preferred` first (the chat in front of the
 * panes, or the focused pane), then any visible receiver in `scope`.
 */
export function findInsertTextReceiver(
  scope: ParentNode,
  preferred: readonly (Element | null | undefined)[]
): HTMLElement | undefined {
  for (const container of preferred) {
    if (!container) continue
    if (container instanceof HTMLElement && container.hasAttribute('data-insert-text'))
      return container
    const inside = container.querySelector<HTMLElement>('[data-insert-text]')
    if (inside) return inside
  }
  for (const candidate of scope.querySelectorAll<HTMLElement>('[data-insert-text]')) {
    if (candidate.closest('[inert]') || candidate.getClientRects().length === 0) continue
    return candidate
  }
  return undefined
}

/*
 * "Send to chat": the browser pane hands files (a screenshot, an element's crop and context) to
 * the chat in front of the person the same way. A receiver that can stage files marks its root
 * with `data-insert-files` and answers through `settle`: undefined once every file is staged, or
 * the words saying why one could not be.
 */
const INSERT_FILES_EVENT = 'adea:insert-files'

/** A file as the chat's tray reads it: a display name, its size and its bytes. */
export type InsertedFile = Readonly<{
  name: string
  size: number
  arrayBuffer(): Promise<ArrayBuffer>
}>

type InsertFilesDetail = Readonly<{
  files: readonly InsertedFile[]
  settle(refusal: string | undefined): void
}>

/**
 * Delivers files to a receiver. Resolves with undefined when the receiver staged them all, with
 * its words when it refused one, or with `false` when nothing there takes files.
 */
export function dispatchInsertFiles(
  target: Element,
  files: readonly InsertedFile[]
): Promise<string | undefined | false> {
  return new Promise((resolve) => {
    let settled = false
    const event = new CustomEvent<InsertFilesDetail>(INSERT_FILES_EVENT, {
      detail: {
        files,
        settle(refusal) {
          if (settled) return
          settled = true
          resolve(refusal)
        },
      },
      cancelable: true,
    })
    target.dispatchEvent(event)
    if (!event.defaultPrevented && !settled) {
      settled = true
      resolve(false)
    }
  })
}

/** Registers a file receiver on its root element; returns the cleanup. */
export function listenInsertFiles(
  element: HTMLElement,
  insert: (files: readonly InsertedFile[]) => Promise<string | undefined>
): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<InsertFilesDetail>).detail
    if (!detail || !Array.isArray(detail.files) || detail.files.length === 0) return
    event.preventDefault()
    insert(detail.files).then(
      (refusal) => detail.settle(refusal),
      () => detail.settle('The files could not be attached.')
    )
  }
  element.addEventListener(INSERT_FILES_EVENT, listener)
  return () => element.removeEventListener(INSERT_FILES_EVENT, listener)
}
