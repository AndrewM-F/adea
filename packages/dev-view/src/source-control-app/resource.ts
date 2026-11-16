/*
 * Resource reads that never throw. Solid rethrows an errored resource's error
 * from the accessor, and this app has no error boundary, so one failed read
 * (a rate limit, a revoked token) would tear down the pane that reads it
 * instead of reaching its "could not be loaded" message. The accessor here
 * returns undefined while the read is errored; `.error` and `.loading` carry
 * the state the panes already render.
 *
 * Reads never suspend (see `createShownResource`): this app has no Suspense boundary of its own,
 * so a suspending read swapped the whole view for the workspace loading state, and every panel
 * here already renders its own loading state from `.loading`. A reload of the shown source keeps
 * the shown value; a load for another source (by `identity`) reads `undefined` until it lands.
 */
import type { ResourceActions, ResourceFetcher, ResourceSource } from 'solid-js'

import { createShownResource, type ShownResourceOptions } from '../shown-resource'

export type ReadResource<T> = {
  (): T | undefined
  readonly loading: boolean
  readonly error: unknown
}

export function createReadResource<T, S>(
  source: ResourceSource<S>,
  fetcher: ResourceFetcher<S, T>,
  options?: ShownResourceOptions<S>
): [ReadResource<T>, ResourceActions<T | undefined>] {
  const [resource, actions] = createShownResource<T, S>(source, fetcher, {
    ...options,
    suspend: false,
  })
  const read = (): T | undefined => (resource.error === undefined ? resource() : undefined)
  Object.defineProperties(read, {
    loading: { get: () => resource.loading },
    error: { get: () => resource.error },
  })
  return [read as ReadResource<T>, actions]
}
