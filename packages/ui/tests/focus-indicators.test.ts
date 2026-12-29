// A focus cue drawn only as a shadow can be missing (WCAG 2.4.7): forced colors drop every shadow,
// and an inset one on a canvas sits under the picture the canvas paints.
import { expect, test } from 'bun:test'
import { join } from 'node:path'

test('no stylesheet draws focus with a shadow where only an outline shows', async () => {
  const root = join(import.meta.dir, '../../..')
  const found: string[] = []
  for await (const file of new Bun.Glob('{packages,apps}/*/src/**/*.css').scan(root)) {
    const css = (await Bun.file(join(root, file)).text()).replaceAll(/\/\*[\s\S]*?\*\//g, '')
    for (const [, selector, body] of css.matchAll(/([^{}]*:focus[^{}]*)\{([^{}]*)\}/g)) {
      if (!/box-shadow:/.test(body!)) continue
      const outline = /outline:(?!\s*(?:none|0))/.test(body!)
      if (!outline && (/outline:/.test(body!) || /box-shadow:[^;]*\binset\b/.test(body!)))
        found.push(`${file}: ${selector!.trim()}`)
    }
  }
  expect(found).toEqual([])
})

test('focus the app moves adds no second ring to a text field', async () => {
  const css = await Bun.file(join(import.meta.dir, '../src/styles/base.css')).text()
  expect(css.match(/\[data-focus-attention\]:focus[^{]*/g)?.map((each) => each.trim())).toEqual([
    '[data-focus-attention]:focus:not(input, textarea)',
  ])
})
