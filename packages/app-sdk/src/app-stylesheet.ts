/**
 * An installed app's stylesheet, kept to the app's own views.
 *
 * An app's `app/main.css` is Tailwind output: the utilities its own code uses, in the same
 * `utilities` layer as Adea's. Linked as it is, its rules come after Adea's, so a plain utility the
 * app uses (`justify-start`, `px-2`) beats a variant of the same property Adea's own chrome relies
 * on, and the rail, tabs or top bar change shape the moment the app is installed. Scoping every
 * style rule to the element the shell renders around the app's views (`APP_VIEW_ATTRIBUTE`) keeps
 * the app's rules off everything else, with their order and specificity unchanged inside the app.
 */

/** The attribute on the element around an installed app's views; its value is the app id. */
export const APP_VIEW_ATTRIBUTE = 'data-adea-app'

/** Group rules whose contents are rules, scoped one by one. */
const GROUP_RULES = new Set(['layer', 'media', 'supports', 'container', 'starting-style'])

type Item = Readonly<{ prelude: string; block?: string }>

/** Index past an escape, string or comment starting at `start`, or `start` when there is none. */
function skipOpaque(css: string, start: number): number {
  const char = css[start]
  // Tailwind escapes selectors (`.content-\[\'a\'\]`): an escaped quote or brace is not syntax.
  if (char === '\\') return start + 2
  if (char === '/' && css[start + 1] === '*') {
    const end = css.indexOf('*/', start + 2)
    return end === -1 ? css.length : end + 2
  }
  if (char === '"' || char === "'") {
    let index = start + 1
    while (index < css.length && css[index] !== char) index += css[index] === '\\' ? 2 : 1
    return index + 1
  }
  return start
}

/** Splits a rule list into statements (`@layer a, b;`) and rules with their blocks. */
function splitRules(css: string): Item[] {
  const items: Item[] = []
  // Skip declaration text in bulk. Only braces and the starts of opaque spans affect depth.
  const syntax = /[{}\\/"']/g
  let index = 0
  let start = 0
  while (index < css.length) {
    const skipped = skipOpaque(css, index)
    if (skipped !== index) {
      index = skipped
      continue
    }
    const char = css[index]
    if (char === ';') {
      const prelude = css.slice(start, index).trim()
      if (prelude) items.push({ prelude: `${prelude};` })
      start = index += 1
      continue
    }
    if (char === '{') {
      let depth = 1
      let cursor = index + 1
      while (cursor < css.length && depth > 0) {
        syntax.lastIndex = cursor
        if (!syntax.test(css)) {
          cursor = css.length
          break
        }
        cursor = syntax.lastIndex - 1
        const past = skipOpaque(css, cursor)
        if (past !== cursor) {
          cursor = past
          continue
        }
        if (css[cursor] === '{') depth += 1
        else if (css[cursor] === '}') depth -= 1
        cursor += 1
      }
      items.push({
        prelude: css.slice(start, index).trim(),
        block: css.slice(index + 1, cursor - 1),
      })
      start = index = cursor
      continue
    }
    index += 1
  }
  return items
}

const stripComments = (text: string) =>
  !text.includes('/*') ? text : text.replace(/\/\*[\s\S]*?\*\//g, '').trim()

function scopeRules(css: string, scope: string): string {
  const out: string[] = []
  let styleRules: string[] = []
  const flush = () => {
    if (styleRules.length > 0) out.push(`@scope (${scope}){${styleRules.join('')}}`)
    styleRules = []
  }
  for (const item of splitRules(css)) {
    const prelude = stripComments(item.prelude)
    if (item.block === undefined) {
      flush()
      out.push(prelude)
      continue
    }
    if (!prelude.startsWith('@')) {
      styleRules.push(`${prelude}{${item.block}}`)
      continue
    }
    flush()
    const name = /^@([\w-]+)/.exec(prelude)?.[1]?.toLowerCase() ?? ''
    // @keyframes, @property, @font-face and the like are global by nature and name what they
    // define, so they stay as they are.
    out.push(
      GROUP_RULES.has(name)
        ? `${prelude}{${scopeRules(item.block, scope)}}`
        : `${prelude}{${item.block}}`
    )
  }
  flush()
  return out.join('\n')
}

/**
 * Resolves the stylesheet's relative `url()`s against its own URL: as a `<style>` element it would
 * otherwise resolve them against the page.
 */
function absoluteUrls(css: string, url: string): string {
  // A served path (`/__apps/...`) stays a path on the page's own origin.
  const sameOrigin = !/^[a-z][a-z0-9+.-]*:/i.test(url)
  const base = new URL(url, 'http://app.invalid/').href
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (match, _quote: string, value: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(value)) return match
    try {
      const resolved = new URL(value, base)
      const target = sameOrigin
        ? `${resolved.pathname}${resolved.search}${resolved.hash}`
        : resolved.href
      return `url("${target}")`
    } catch {
      return match
    }
  })
}

/**
 * The app's stylesheet with every style rule scoped to the app's own views. Where the web view
 * has no `@scope` (WebKit before Safari 17.4) it is returned unscoped, as it was linked before:
 * an unknown `@scope` would drop every rule and leave the app unstyled.
 */
export function scopeAppStylesheet(
  css: string,
  id: string,
  url: string,
  canScope = typeof globalThis.CSSScopeRule !== 'undefined' || !('CSSRule' in globalThis)
): string {
  const resolved = absoluteUrls(css, url)
  if (!canScope) return resolved
  return scopeRules(resolved, `[${APP_VIEW_ATTRIBUTE}="${id.replaceAll('"', '\\"')}"]`)
}
