import { createSignal } from 'solid-js'

/**
 * Where an open message thread is drawn: Agent view's Threads sidebar registers its slot here
 * while it is open, and the conversation draws the thread into it at the sidebar's full width
 * instead of opening a second column beside the transcript. With no slot (Threads closed, or a
 * host without it) the conversation keeps its own thread column.
 */
const [messageThreadHost, setHost] = createSignal<HTMLElement | undefined>(undefined, {
  ownedWrite: true,
})

export { messageThreadHost }

/** Registers `element` as the thread slot; the returned cleanup clears it if it still holds. */
export function registerMessageThreadHost(element: HTMLElement): () => void {
  setHost(element)
  return () => {
    if (messageThreadHost() === element) setHost(undefined)
  }
}
