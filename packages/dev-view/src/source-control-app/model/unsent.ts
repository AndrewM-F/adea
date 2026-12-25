/*
 * Comments and replies typed but not sent, kept while this window lives. A tab
 * change, another pull request or a re-read thread rebuilds the field, and
 * must not throw away what was typed into it.
 */
import { createSignal, untrack } from 'solid-js'

const kept = new Map<string, string>()

/** The text of one field. `take` hands it over to be sent, so a field rebuilt meanwhile does
 *  not offer it again; then `sent` empties the field, or `restore` keeps the text after a
 *  failure. */
export function createUnsentText(key: string) {
  const [text, setText] = createSignal(kept.get(key) ?? '')
  const set = (value: string) => {
    if (value) kept.set(key, value)
    else kept.delete(key)
    setText(value)
  }
  const take = () => {
    kept.delete(key)
    return untrack(text).trim()
  }
  const sent = () => setText('')
  const restore = () => {
    if (!kept.has(key)) kept.set(key, untrack(text))
  }
  return { text, set, take, sent, restore }
}
