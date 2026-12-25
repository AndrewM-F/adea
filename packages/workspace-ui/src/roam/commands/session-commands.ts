// What the open session offers in the workspace search. Each part of the session's view offers its
// own while the person may use them, so the search never lists one that Roam would refuse.
import { createEffect, createSignal, type Accessor } from 'solid-js'

export type SessionCommand = Readonly<{ id: string; label: string; run: () => void }>
export type SessionCommandResult = Readonly<{
  id: string
  kind: 'session-command'
  label: string
  /** The session it works on. */
  secondary: string
  messageId?: undefined
  workspaceId: string
  run: () => void
}>

type Offer = Readonly<{ session: Accessor<string>; commands: Accessor<readonly SessionCommand[]> }>
const [offers, setOffers] = createSignal<readonly Offer[]>([])

/** Offers `commands` for as long as the caller is mounted. `session` is its title. */
export function offerSessionCommands(
  session: Accessor<string>,
  commands: Accessor<readonly SessionCommand[]>
): void {
  const offer: Offer = { session, commands }
  createEffect(
    () => offer,
    () => {
      setOffers((now) => [...now, offer])
      return () => setOffers((now) => now.filter((each) => each !== offer))
    }
  )
}

export const sessionCommands = (workspaceId: string): readonly SessionCommandResult[] =>
  offers().flatMap(({ session, commands }) =>
    commands().map(({ id, label, run }) => ({
      id,
      kind: 'session-command' as const,
      label,
      secondary: `In ${session()}`,
      workspaceId,
      run,
    }))
  )
