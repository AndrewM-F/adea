import { describe, expect, test } from 'bun:test'
import { createSignal, flush } from 'solid-js'

import { createInstalledAppSidecars } from '../src/lib/installed-app-sidecars'

type State = Awaited<ReturnType<ReturnType<typeof createInstalledAppSidecars>['restartSidecar']>>

const running = (port: number): State => ({ status: 'running', info: { port } })
const settled = async () => {
  await Bun.sleep(0)
  flush()
}

/** A shell that answers each start with what runs for that project now. */
function setup(states: Record<string, State>, open?: string) {
  const [project, setProject] = createSignal(open)
  const started: string[] = []
  const answer = async (id = '') => {
    started.push(id)
    return states[id] ?? { status: 'unavailable' as const }
  }
  const sidecars = createInstalledAppSidecars({ start: answer, restart: answer, project })
  const openProject = (id: string | undefined) => {
    setProject(id)
    flush()
  }
  return { sidecars, started, openProject }
}

describe('an installed app’s sidecars in the window', () => {
  test('a sidecar that failed starts again when its app comes back on screen', async () => {
    const states: Record<string, State> = { '': { status: 'failed', message: 'exited' } }
    const { sidecars } = setup(states)
    const state = sidecars.sidecar()
    await settled()
    expect(state().status).toBe('failed')
    states[''] = running(4001)
    sidecars.refresh()
    flush()
    expect(state().status).toBe('starting')
    await settled()
    expect(state()).toEqual(running(4001))
  })

  test('one that still runs keeps its state, so its views don’t draw again', async () => {
    const { sidecars } = setup({ '': running(4001) })
    const state = sidecars.sidecar()
    await settled()
    const before = state()
    sidecars.refresh()
    flush()
    expect(state()).toBe(before)
    await settled()
    expect(state()).toBe(before)
  })

  test('nothing starts for an app whose views never read a sidecar', () => {
    const { sidecars, started } = setup({ '': running(4001) })
    sidecars.refresh()
    expect(started).toEqual([])
  })

  test('a view that names no scope follows the open project', async () => {
    const { sidecars, openProject } = setup({ one: running(4001), two: running(4002) })
    const state = sidecars.sidecar()
    await settled()
    expect(state().status).toBe('unavailable')
    openProject('one')
    state()
    await settled()
    expect(state()).toEqual(running(4001))
    openProject('two')
    state()
    await settled()
    expect(state()).toEqual(running(4002))
  })

  test('after a restart another project’s kept state is asked for again', async () => {
    const states: Record<string, State> = { one: running(4001), two: running(4001) }
    const { sidecars, openProject } = setup(states, 'one')
    const state = sidecars.sidecar()
    await settled()
    openProject('two')
    state()
    await settled()
    // An app-scoped sidecar is one process for every project.
    states.one = states.two = running(4009)
    expect(await sidecars.restartSidecar()).toEqual(running(4009))
    openProject('one')
    state()
    await settled()
    expect(state()).toEqual(running(4009))
  })

  test('a start that answers after a restart does not bring the old state back', async () => {
    const first = Promise.withResolvers<State>()
    const sidecars = createInstalledAppSidecars({
      start: () => first.promise,
      restart: async () => running(4002),
      project: () => undefined,
    })
    const state = sidecars.sidecar()
    await sidecars.restartSidecar()
    first.resolve(running(4001))
    await settled()
    expect(state()).toEqual(running(4002))
  })

  test('where there is no shell, a sidecar is unavailable', async () => {
    const sidecars = createInstalledAppSidecars({ project: () => undefined })
    expect(sidecars.sidecar()()).toEqual({ status: 'unavailable' })
    expect(await sidecars.restartSidecar()).toEqual({ status: 'unavailable' })
    await expect(sidecars.sidecarFetch('/')).rejects.toThrow('sidecar unavailable')
  })
})
