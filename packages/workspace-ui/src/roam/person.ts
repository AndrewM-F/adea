import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamPlaceOps } from '@adea-ai/types/roam/place'
import { createEffect, createSignal, type Accessor } from 'solid-js'

/** The signed-in person's id in Roam. */
export function createRoamPerson(source: Accessor<RoamConnection<RoamPlaceOps> | undefined>) {
  const [person, setPerson] = createSignal<string>()
  const [failed, setFailed] = createSignal(false)
  const [attempt, setAttempt] = createSignal(0)
  createEffect(
    () => [source(), attempt()] as const,
    ([roam]) => {
      setPerson(undefined)
      setFailed(false)
      if (!roam) return
      let current = true
      roam.call('roam.identity', {}).then(
        ({ personId }) => {
          if (current) setPerson(personId)
        },
        () => {
          if (current) setFailed(true)
        }
      )
      return () => {
        current = false
      }
    }
  )
  return { person, failed, retry: () => setAttempt((count) => count + 1) }
}
