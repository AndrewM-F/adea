import { tailwindSources, type TailwindSourcesOptions } from '@adea-ai/ui/vite'
import type { HmrContext, ModuleNode, Plugin } from 'vite'

type HotUpdate = (context: HmrContext) => Promise<ModuleNode[] | void> | ModuleNode[] | void

/**
 * One source walk per burst of edits, never one per edited file.
 *
 * The shared plugin regenerates the Tailwind `@source` list on every hot update by walking the
 * whole client import graph: it parses every reachable module and builds a fresh Vite resolver
 * for the walk. Vite calls `handleHotUpdate` once per changed file without waiting for the
 * previous call, so a branch switch or a GitButler pull that touches a few hundred files starts a
 * few hundred whole-graph walks at once, each holding its own parsed copy of the graph. In the
 * developer app that grew the Vite heap by about a gigabyte per pull until it hit the heap limit
 * and the dev server died.
 *
 * Here at most one walk runs at a time. Edits that arrive while one runs share a single follow-up
 * walk, which starts after the running one finishes, so it reads every file written before it
 * began. Each caller still gets its own modules back, plus the stylesheet when the walk changed it.
 *
 * The plugin also kept every finished walk's parsed graph reachable (its memo outlived the walk in
 * an async context). That is fixed in @adea-ai/ui itself; until the release with the fix is
 * installed, fewer walks are what keeps the dev server's heap in bounds.
 */
export function coalesceHotUpdate(plugin: Plugin): Plugin {
  const hook = plugin.handleHotUpdate
  const handler = (typeof hook === 'function' ? hook : hook?.handler) as HotUpdate | undefined
  if (!handler) return plugin
  type Walk = { first: HmrContext; done: Promise<ModuleNode[] | void> }
  // The walk that runs or ran last, and the one that waits for it (not started yet).
  let tail: Promise<unknown> = Promise.resolve()
  let waiting: Walk | undefined
  const handleHotUpdate = async (context: HmrContext) => {
    let walk = waiting
    if (!walk) {
      const queued: Walk = {
        first: context,
        done: tail.then(() => {
          // Started: it may already have read the files of later edits, so they need a new walk.
          if (waiting === queued) waiting = undefined
          return handler.call(plugin as never, context)
        }),
      }
      walk = waiting = queued
      tail = queued.done.catch(() => undefined)
    }
    const modules = await walk.done
    if (walk.first === context) return modules
    if (!modules) return undefined
    // The walk changed the stylesheet: this edit's modules plus the stylesheet modules it added.
    const added = modules.filter((module) => !walk.first.modules.includes(module))
    return [...new Set([...context.modules, ...added])]
  }
  return { ...plugin, handleHotUpdate }
}

/** The web and desktop builds share one client graph and stylesheet. */
export function adeaTailwindSources(
  webRoot: string,
  options: Pick<TailwindSourcesOptions, 'check' | 'watch'> = {}
) {
  return coalesceHotUpdate(
    tailwindSources({
      name: 'adea',
      webRoot,
      entrypoints: [
        'src/start/client.tsx',
        // TanStack Start injects the router through StartClient's runtime; it
        // is not a source import from client.tsx, so include its real app entry.
        'src/start/router.tsx',
      ],
      styleEntry: 'src/start/globals.css',
      watch: ['src', '../../packages', ...(options.watch ?? [])],
      check: options.check,
    }) as Plugin
  )
}
