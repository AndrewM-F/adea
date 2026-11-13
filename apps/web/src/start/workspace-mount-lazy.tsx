import { onMount, type Component, type JSX } from 'solid-js'

import lazyComponent from '../components/lazy-component'

declare const __ADEA_DESKTOP_COMPONENTS__: boolean

/**
 * The workspace, loaded on demand, where the root renders it: the desktop app and local
 * development. The build octy.ink serves carries no workspace code (the build-time constant lets
 * it drop the import): an in-app link to the root opens Today, as the worker does for a full load.
 */
export function workspaceMount(loading: () => JSX.Element): Component {
  return __ADEA_DESKTOP_COMPONENTS__
    ? lazyComponent(() => import('./workspace-mount').then((m) => m.default), {
        loading,
        ssr: false,
      })
    : () => {
        onMount(() => window.location.replace('/today'))
        return loading()
      }
}
