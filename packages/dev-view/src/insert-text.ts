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
