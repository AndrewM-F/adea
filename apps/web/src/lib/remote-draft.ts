import { createSignal, untrack } from 'solid-js'

/**
 * What the person is writing for another machine, by the field it is in, while this page is open. A
 * machine that drops off for one read takes its controls off the page, and so does another tab of
 * the session: this is where the words wait.
 */
const drafts = new Map<string, string>()

/** A text field's value that outlives the field: its text, a write, and what to clear once sent. */
export function createRemoteDraft(key: () => string) {
  const field = untrack(key)
  const [text, setText] = createSignal(drafts.get(field) ?? '')
  const write = (next: string) => {
    if (next) drafts.set(field, next)
    else drafts.delete(field)
    setText(next)
  }
  /** Clears what was sent. Words written since stay: they are the next message. */
  const sent = (written: string) => {
    if (drafts.get(field) === written) write('')
  }
  return [text, write, sent] as const
}
