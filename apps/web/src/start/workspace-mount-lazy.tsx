import { onSettled, type Component } from 'solid-js'
import { type JSX } from '@solidjs/web'

import lazyComponent from '../components/lazy-component'

declare const __ADEA_DESKTOP_COMPONENTS__: boolean

/**
 * The workspace, loaded on demand, where the root renders it: the desktop app and local
 * development. The build octy.ink serves carries no workspace code (the build-time constant lets
 * it drop the import): an in-app link to the root opens Home, as the worker does for a full load.
 * The server build never renders the workspace (`ssr: false`), so it drops the import too and
 * keeps the browser-only workspace modules out of the server bundle.
 */
export function workspaceMount(loading: () => JSX.Element): Component {
  return __ADEA_DESKTOP_COMPONENTS__ && !import.meta.env.SSR
    ? lazyComponent(() => import('./workspace-mount').then((m) => m.default), {
        loading,
        ssr: false,
        essential: true,
      })
    : __ADEA_DESKTOP_COMPONENTS__
      ? loading
      : () => {
          onSettled(() => window.location.replace('/home'))
          return loading()
        }
}
