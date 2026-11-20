/*
 * Resource reads that never throw. A failed read must reach the panel's "could not be loaded"
 * message instead of tearing down the pane that reads it (this app has no error boundary). The
 * accessor here returns undefined while the read is errored; `.error` and `.loading` carry
 * the state the panes already render.
 *
 * Reads never wait (see `createShownResource`): this app has no `<Loading>` boundary of its own,
 * so a waiting read would hold the whole view, and every panel here already renders its own
 * loading state from `.loading`. A reload of the shown source keeps
 * the shown value; a load for another source (by `identity`) reads `undefined` until it lands.
 */
import {
  createShownResource,
  type ResourceActions,
  type ResourceFetcher,
  type ResourceSource,
  type ShownResourceOptions,
} from '../shown-resource'

export type ReadResource<T> = {
  (): T | undefined
  readonly loading: boolean
  readonly error: unknown
}

export function createReadResource<T, S>(
  source: ResourceSource<S>,
  fetcher: ResourceFetcher<S, T>,
  options?: ShownResourceOptions<S>
): [ReadResource<T>, ResourceActions<T>] {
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
