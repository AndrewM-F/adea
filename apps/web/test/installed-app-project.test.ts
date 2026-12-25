import { describe, expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'

import { createInstalledAppProject } from '../src/lib/installed-app-project'

const settled = async () => {
  flush()
  await Bun.sleep(0)
  flush()
}

/** A window just started: the runtime isn't bound, no project is listed, Dev was never opened. */
function start() {
  const [ready, setReady] = createSignal(false)
  const [open, setOpen] = createSignal<string>()
  const [listed, setListed] = createSignal<readonly { id: string; name: string }[]>()
  const reads: string[] = []
  const project = createRoot(() =>
    createInstalledAppProject({
      ready,
      open,
      listed,
      read: async (id) => {
        reads.push(id)
        if (id === 'removed') return undefined
        return { id: `root-${id}`, root: `/work/${id}`, name: id }
      },
    })
  )
  return { project, reads, setReady, setOpen, setListed }
}

describe('the project installed apps work in', () => {
  test('is the one Dev would open, before Dev was opened in this window', async () => {
    const { project, reads, setReady, setListed } = start()
    setListed([
      { id: 'site', name: 'My site' },
      { id: 'api', name: 'API' },
    ])
    await settled()
    expect(project()).toBeUndefined()
    setReady(true)
    await settled()
    expect(project()).toEqual({ id: 'root-site', root: '/work/site', name: 'My site' })
    expect(reads).toEqual(['site'])
  })

  test('is read once the runtime is bound when the window opened on a project', async () => {
    const { project, reads, setReady, setOpen } = start()
    setOpen('api')
    await settled()
    expect(reads).toEqual([])
    setReady(true)
    await settled()
    expect(project()?.id).toBe('root-api')
  })

  test('is the first listed one when the project that was open is gone', async () => {
    const { project, reads, setReady, setOpen, setListed } = start()
    setOpen('removed')
    setListed([{ id: 'site', name: 'My site' }])
    setReady(true)
    await settled()
    await settled()
    expect(reads).toEqual(['removed', 'site'])
    expect(project()?.id).toBe('root-site')
  })

  test('follows the project opened in Dev', async () => {
    const { project, setReady, setOpen, setListed } = start()
    setReady(true)
    setListed([{ id: 'site', name: 'My site' }])
    await settled()
    setOpen('api')
    await settled()
    expect(project()?.id).toBe('root-api')
  })
})
