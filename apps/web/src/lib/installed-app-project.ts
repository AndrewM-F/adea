// The project installed apps work in: the one Dev has open, or, before Dev was opened in this
// window, the one Dev would open. So an app opened first after a restart has its project too, also
// when the project that was open is gone since.
import type { AppProject } from '@adea-ai/app-sdk/host'
import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'

export function createInstalledAppProject(
  input: Readonly<{
    /** False while no installed app could ask for it, or this machine's runtime isn't bound yet. */
    ready: Accessor<boolean>
    /** The project Dev has open. */
    open: Accessor<string | null | undefined>
    /** The workspace's projects in the order Dev falls back through; undefined while they load. */
    listed: Accessor<readonly Readonly<{ id: string; name: string }>[] | undefined>
    read(id: string): Promise<AppProject | undefined>
  }>
): Accessor<AppProject | undefined> {
  const [found, setFound] = createSignal<AppProject>()
  // A project that is open but nowhere to be found, and not listed: removed since it was opened.
  const [gone, setGone] = createSignal<string>()
  const projectId = createMemo(() => {
    if (!input.ready()) return undefined
    const open = input.open()
    const listed = input.listed()
    const removed = open === gone() && !listed?.some((project) => project.id === open)
    return (removed ? undefined : open) || listed?.[0]?.id
  })
  createEffect(projectId, (id) => {
    setFound(undefined)
    if (!id) return
    let current = true
    void input.read(id).then(
      (project) => {
        if (!current) return
        setFound(project)
        if (!project) setGone(id)
      },
      () => undefined
    )
    return () => {
      current = false
    }
  })
  return createMemo(() => {
    const project = found()
    if (!project) return undefined
    const name = input.listed()?.find((listed) => listed.id === projectId())?.name
    return name === undefined || name === project.name ? project : { ...project, name }
  })
}
