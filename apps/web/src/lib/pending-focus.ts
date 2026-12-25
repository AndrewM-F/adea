import { createEffect, type Accessor } from 'solid-js'

import { focusFell } from './form-focus'

/**
 * A page whose every answer replaces its title, and often the button just pressed. Unless the
 * person has moved on, focus goes to the title that shows, so the answer is read and Tab carries
 * on from it. Returns the ref for those titles, or for the button that takes the pressed one's
 * place; `answer` is undefined while there is none.
 */
export function createAnswerFocus(answer: Accessor<string | undefined>) {
  let title: HTMLElement | undefined
  createEffect(
    answer,
    (now) => {
      if (now === undefined) return
      if (focusFell()) title?.focus()
    },
    { defer: true }
  )
  return (element: HTMLElement) => {
    title = element
  }
}
