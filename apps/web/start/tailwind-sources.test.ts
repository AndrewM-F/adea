import { describe, expect, test } from 'bun:test'
import type { HmrContext, ModuleNode, Plugin } from 'vite'

import { coalesceHotUpdate } from './tailwind-sources'

const mod = (id: string) => ({ id }) as unknown as ModuleNode
const edit = (file: string) => ({ file, modules: [mod(file)] }) as unknown as HmrContext

/** A stand-in for the shared plugin's hot update: one whole-graph walk per call. */
function walker(changesStyles: boolean) {
  const calls: string[] = []
  const gates: Array<() => void> = []
  const styles = mod('globals.css')
  const plugin: Plugin = {
    name: 'adea-ui-tailwind-sources',
    async handleHotUpdate(context) {
      calls.push(context.file)
      await new Promise<void>((resolve) => gates.push(resolve))
      return changesStyles ? [...context.modules, styles] : undefined
    },
  }
  return { plugin, calls, gates, styles }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('Tailwind source walks during hot updates', () => {
  test('a burst of edits walks at most twice: the running walk and one after it', async () => {
    const { plugin, calls, gates } = walker(false)
    const hook = coalesceHotUpdate(plugin).handleHotUpdate as (c: HmrContext) => Promise<unknown>
    const first = hook(edit('a.tsx'))
    await settle()
    // A pull rewrites many files while the first walk runs.
    const rest = Array.from({ length: 200 }, (_, i) => hook(edit(`f${i}.tsx`)))
    await settle()
    expect(calls).toEqual(['a.tsx'])
    gates.shift()!()
    await first
    await settle()
    expect(calls).toEqual(['a.tsx', 'f0.tsx'])
    gates.shift()!()
    expect(await Promise.all(rest)).toEqual(rest.map(() => undefined))
    expect(calls).toHaveLength(2)
  })

  test('an edit after a walk started gets a walk of its own', async () => {
    const { plugin, calls, gates } = walker(false)
    const hook = coalesceHotUpdate(plugin).handleHotUpdate as (c: HmrContext) => Promise<unknown>
    const one = hook(edit('a.tsx'))
    await settle()
    const two = hook(edit('b.tsx'))
    gates.shift()!()
    await one
    await settle()
    const three = hook(edit('c.tsx'))
    await settle()
    expect(calls).toEqual(['a.tsx', 'b.tsx'])
    gates.shift()!()
    await two
    await settle()
    expect(calls).toEqual(['a.tsx', 'b.tsx', 'c.tsx'])
    gates.shift()!()
    await three
  })

  test('every edit that shared a walk that changed the stylesheet updates it too', async () => {
    const { plugin, gates, styles } = walker(true)
    const hook = coalesceHotUpdate(plugin).handleHotUpdate as (c: HmrContext) => Promise<unknown>
    const running = hook(edit('a.tsx'))
    await settle()
    const b = hook(edit('b.tsx'))
    const c = hook(edit('c.tsx'))
    gates.shift()!()
    expect(await running).toEqual([mod('a.tsx'), styles])
    await settle()
    gates.shift()!()
    expect(await b).toEqual([mod('b.tsx'), styles])
    expect(await c).toEqual([mod('c.tsx'), styles])
  })

  test('a plugin without a hot update is returned as it is', () => {
    const plugin: Plugin = { name: 'plain' }
    expect(coalesceHotUpdate(plugin)).toBe(plugin)
  })
})
