/**
 * Lucide icons as data, drawn by one shared component.
 *
 * From @lucide/solid 1.88 each icon module is its own component: every SVG element is a
 * JSX element with a reactive `vector-effect` binding, so the Solid compiler emits a
 * template, a clone and an effect per path. Up to 1.86 an icon was a list of
 * `[tag, attributes]` pairs that the package's shared `Icon` drew. The SVG that reaches
 * the page is the same, but the compiled per-element code made the desktop startup
 * graph 51 KB larger (raw; about 5 KB gzipped) for the same glyphs.
 *
 * This plugin turns each icon module back into data plus `Icon` before Solid compiles it.
 * `Icon` still ships in the package and draws through the same attribute builder
 * (`buildLucideIconNode`), which adds `vector-effect="non-scaling-stroke"` exactly when
 * `nonScalingStroke` is set, so props, context, classes and aliases behave as before. A
 * module that is not in the shape below is left untouched, so a future Lucide layout
 * costs bytes (the bundle budget reports it) instead of breaking icons.
 */
import type { Plugin } from 'vite'

const ICON_FACTORY = 'virtual:adea-lucide-icon-factory'
const RESOLVED_ICON_FACTORY = '\0' + ICON_FACTORY

const ICON_MODULE = /\/@lucide\/solid\/dist\/source\/icons\/[^/]+\.jsx$/
const ICON_DATA = /var iconData = (\{[^;]*\});\n/
const ELEMENTS =
  /const elements = \[([\s\S]*?)\];\n\s*return <svg \{\.\.\.icon\.attributes\(\)\}>\{\[\.\.\.elements, props\.children\]\}<\/svg>;/
const ELEMENT = /<(\w+)((?:\s+[\w-]+=\{(?:"[^"]*"|icon\.vectorEffect\(\))\})*)\s*\/>/g
const ATTRIBUTE = /([\w-]+)=\{(?:"([^"]*)"|icon\.vectorEffect\(\))\}/g

/** The icon module rewritten as data drawn by `Icon`, or undefined if it is not an icon in the 1.88 shape. */
export function lucideIconAsData(source: string): string | undefined {
  if (!source.includes('useLucideIcon')) return undefined
  const data = ICON_DATA.exec(source)
  const elements = ELEMENTS.exec(source)
  if (!data || !elements) return undefined

  const node: [string, Record<string, string>][] = []
  let rest = elements[1]!
  for (const [element, tag, attributeText] of elements[1]!.matchAll(ELEMENT)) {
    const attributes: Record<string, string> = {}
    for (const [, name, value] of attributeText!.matchAll(ATTRIBUTE)) {
      // `vector-effect` comes from `nonScalingStroke`; Icon's attribute builder adds it.
      if (value !== undefined) attributes[name!] = value
    }
    node.push([tag!, attributes])
    rest = rest.replace(element, '')
  }
  if (node.length === 0 || rest.replace(/[\s,]/g, '') !== '') return undefined

  const iconData = data[1]!.replace(/\s*\}$/, `, node: ${JSON.stringify(node)} }`)
  return [
    'import Icon from "../Icon";',
    `import { makeIcon } from "${ICON_FACTORY}";`,
    `var iconData = ${iconData};`,
    'export default /* @__PURE__ */ makeIcon(Icon, iconData);',
    '',
  ].join('\n')
}

/** Rewrites @lucide/solid icon modules to data before Solid compiles them, in every environment. */
export function lucideIconData(): Plugin {
  return {
    name: 'adea-lucide-icon-data',
    enforce: 'pre',
    resolveId(id) {
      return id === ICON_FACTORY ? RESOLVED_ICON_FACTORY : null
    },
    load(id) {
      if (id !== RESOLVED_ICON_FACTORY) return null
      // Same component call and reactive prop merge the Solid compiler emitted
      // for each wrapper, now shared once across the icon modules.
      return `import { createComponent, mergeProps } from '@solidjs/web';
export const makeIcon = (Icon, icon) =>
  (props) => createComponent(Icon, mergeProps(props, { icon }));`
    },
    transform(source, id) {
      if (!ICON_MODULE.test(id.replaceAll('\\', '/').replace(/\?.*$/, ''))) return null
      const code = lucideIconAsData(source)
      return code === undefined ? null : { code, map: null }
    },
  }
}
