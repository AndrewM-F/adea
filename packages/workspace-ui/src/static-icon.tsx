import type { LucideProps } from '@lucide/solid'
import { createRoot, type Component } from 'solid-js'
import { type JSX } from '@solidjs/web'

/**
 * A decorative icon drawn once and copied for every later use.
 *
 * A lucide icon is a small component tree (a dynamic `svg`, merged props and a
 * keyed list of its paths) that builds the same static markup each time. In a
 * transcript every row draws the same few icons, so a long conversation spends
 * a large share of its mount time building identical SVGs. The first use here
 * renders the icon as usual; every later use is a deep copy of that element, so
 * the markup is exactly what the component draws. Only for icons with fixed
 * props: the copy does not follow later prop changes.
 */
export function staticIcon(Icon: Component<LucideProps>): () => JSX.Element {
  let template: Node | undefined
  return () => {
    template ??= createRoot((dispose) => {
      let node: unknown = <Icon aria-hidden="true" />
      while (typeof node === 'function') node = (node as () => unknown)()
      dispose()
      return node as Node
    })
    return template.cloneNode(true) as JSX.Element
  }
}
