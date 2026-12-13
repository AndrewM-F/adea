/**
 * Which host a framed app's commands run under. The window names it once (its host for that app,
 * the one the app's views get); `frame-host.tsx` reads it when a command runs. Kept apart from
 * `frame-host.tsx` so the window can name it without loading the frame code.
 */
import type { AppHost } from './host'

let commandHosts: ((id: string) => AppHost | undefined) | undefined

/** Names the host each framed app's commands run under; returns a function that takes it back. */
export function provideFrameCommandHosts(resolve: (id: string) => AppHost | undefined): () => void {
  commandHosts = resolve
  return () => {
    if (commandHosts === resolve) commandHosts = undefined
  }
}

/** The host a framed app's command runs under, when the window named one. */
export function frameCommandHost(id: string): AppHost | undefined {
  return commandHosts?.(id)
}
