// Which commands a session offers the person now. Roam decides; this only words the answer, so a
// command is off for the reason it would be refused and turns on again when the role changes.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamCommandOps, RoamCommandScope } from '@adea-ai/types/roam/commands'
import { createEffect, createSignal, type Accessor } from 'solid-js'

/** What a command asks of its session: the right it uses, and whether the agent must be working. */
export type CommandNeed = Readonly<{ tick: string; while?: 'working' | 'idle' }>
export type CommandAvailability =
  | Readonly<{ available: true }>
  | Readonly<{ available: false; reason: string }>

export function commandAvailability(
  scope: RoamCommandScope | undefined,
  need: CommandNeed
): CommandAvailability {
  if (!scope) return { available: false, reason: 'Checking what you can do here.' }
  if (!scope.may.includes(need.tick))
    return { available: false, reason: 'Your role in this session does not allow this.' }
  if (need.while === 'working' && !scope.working)
    return { available: false, reason: 'The agent is not working.' }
  if (need.while === 'idle' && scope.working)
    return { available: false, reason: 'Wait until the agent has finished.' }
  return { available: true }
}

/** Follows one session's scope. Until Roam answers, and once it stops answering, nothing is on. */
export function createCommandScope(
  source: Accessor<Readonly<{ roam: RoamConnection<RoamCommandOps>; session: string }> | undefined>
): (need: CommandNeed) => CommandAvailability {
  const [scope, setScope] = createSignal<RoamCommandScope>()
  createEffect(source, (current) => {
    setScope(undefined)
    if (!current) return
    return current.roam.watch(
      'commands.scope',
      { session: current.session },
      { onEvent: (next) => setScope(next), onEnd: () => setScope(undefined) }
    )
  })
  return (need) => commandAvailability(scope(), need)
}
