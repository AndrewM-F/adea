// Apart from request-model: Home and the shell name requests at startup, and only the card answers them.
import type { RoamRequest } from '@adea-ai/types/roam/inbox'

const ASKS = {
  question: 'has a question',
  access: 'asks for access',
  role: 'asks for a role',
  make: 'asks to make something',
  other: 'asks for something',
} as const

/** Kept short so it fits one line; what it is about goes in `requestSubject`. */
export function requestTitle({ detail, asker }: RoamRequest): string {
  return `${asker} ${ASKS[detail.kind]}`
}

/** What is to be made, in a word: `pi.canvas.board` is a board. Another plugin's keeps its name. */
const makeWord = (make: string) => (make.startsWith('pi.') ? make.split('.').at(-1)! : make)

export function requestSubject({ detail, place, description }: RoamRequest): string {
  switch (detail.kind) {
    case 'question':
      return detail.question
    // What Roam gives for this request is always the whole of Admin.
    case 'access':
      return `Admin access to ${place}`
    case 'role':
      return `${detail.role} in ${place}`
    case 'make':
      return `${detail.name ? `${detail.name} (${makeWord(detail.make)})` : makeWord(detail.make)} in ${place}`
    case 'other':
      return description
  }
}
