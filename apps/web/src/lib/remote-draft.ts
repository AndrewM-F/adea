import { createSignal, onCleanup, onSettled, untrack } from 'solid-js'

import { offlineStore } from './offline/current'

/** How long typing rests before the text is kept in the browser. */
const REST_MS = 500

/**
 * What the person is writing for another machine, by the field it is in. A machine that drops off
 * for one read takes its controls off the page, and so does another tab of the session: this is
 * where the words wait. They are also kept in this browser, sealed, for a page that is closed.
 */
const drafts = new Map<string, string>()

/** A text field's value that outlives the field: its text, a write, and what to clear once sent. */
export function createRemoteDraft(key: () => string) {
  const field = untrack(key)
  const record = `remote/${field}`
  const [text, setText] = createSignal(drafts.get(field) ?? '')
  let resting: ReturnType<typeof setTimeout> | undefined
  const save = () => {
    if (resting === undefined) return
    clearTimeout(resting)
    resting = undefined
    void offlineStore()
      .saveDraft(record, drafts.get(field) ?? '')
      .catch(() => undefined)
  }
  onCleanup(save)
  const write = (next: string) => {
    drafts.set(field, next)
    setText(next)
    clearTimeout(resting)
    resting = setTimeout(save, REST_MS)
    // Sent text goes at once, or it would come back and could be sent twice.
    if (!next) save()
  }
  onSettled(() => {
    if (drafts.has(field)) return
    void offlineStore()
      .readDraft(record)
      .catch(() => undefined)
      .then((kept) => {
        if (!kept || drafts.has(field)) return
        drafts.set(field, kept)
        setText(kept)
      })
  })
  /** Clears what was sent. Words written since stay: they are the next message. */
  const sent = (written: string) => {
    if (drafts.get(field) === written) write('')
  }
  return [text, write, sent] as const
}
