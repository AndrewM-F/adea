import { createSignal, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

import pluginIcons from './app-icons/plugin-icons.json'
import { useIconAppearance } from './harness-mark'
import { colorIconUrl, type ColorSvgIcon, type TileAppearance } from './harness-tile'

type Lookup = (productKey: string, appearance: TileAppearance) => ColorSvgIcon | undefined
const [lookup, setLookup] = createSignal<Lookup>()
let requested = false

function loadLookup(): Lookup | undefined {
  const loaded = lookup()
  if (loaded) return loaded
  if (!requested) {
    requested = true
    void import('./plugin-icons-more').then(
      (module) => setLookup(() => module.pluginColorIcon),
      () => {
        requested = false
      }
    )
  }
  return undefined
}

/** Whether the harness icon pack has a logo for marketplace product `productKey`. */
export function hasPluginMark(productKey: string | undefined): productKey is string {
  return productKey !== undefined && Object.hasOwn(pluginIcons, productKey)
}

/**
 * A marketplace product's logo from the harness icon pack (`thesvg-color`), the same marks harness
 * and app tiles draw. A logo that would vanish on the current surface is repainted in the theme's
 * mark colour. `fallback` shows while the logos load.
 */
export function PluginMark(props: {
  productKey: string
  class?: string
  fallback?: JSX.Element
}): JSX.Element {
  const appearance = useIconAppearance()
  const src = () => {
    const find = loadLookup()
    const mode = appearance()
    const icon = find?.(props.productKey, mode)
    return icon ? colorIconUrl(`plugin:${props.productKey}`, icon, mode) : undefined
  }
  return (
    <Show when={src()} fallback={props.fallback}>
      {(url) => (
        <img
          src={url()}
          alt=""
          aria-hidden="true"
          draggable={false}
          class={props.class}
          data-plugin-mark={props.productKey}
        />
      )}
    </Show>
  )
}
