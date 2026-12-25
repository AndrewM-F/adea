import { createSignal, onSettled } from 'solid-js'

import {
  readRemoteHomeLayout,
  REMOTE_HOME_LAYOUT_KEY,
  writeRemoteHomeLayout,
  type RemoteHomeForm,
  type RemoteHomeLayout,
} from '../../../lib/remote-home-layout'

/** The shell's own step from a phone to a wider window. */
const WIDE = '(min-width: 768px)'

/** The arrangement for this window's width, and how the person changes it. */
export function createHomeLayout() {
  const media = window.matchMedia(WIDE)
  const formHere = (): RemoteHomeForm => (media.matches ? 'wide' : 'phone')
  const [form, setForm] = createSignal<RemoteHomeForm>(formHere())
  const [layout, setLayout] = createSignal<RemoteHomeLayout>(readRemoteHomeLayout(formHere()))
  const change = () => {
    const next = formHere()
    setForm(next)
    setLayout(readRemoteHomeLayout(next))
  }
  onSettled(() => {
    // Another tab's arrangement; cleared storage names no key.
    const stored = ({ key }: StorageEvent) => {
      if (key === null || key === REMOTE_HOME_LAYOUT_KEY) change()
    }
    media.addEventListener('change', change)
    window.addEventListener('storage', stored)
    return () => {
      media.removeEventListener('change', change)
      window.removeEventListener('storage', stored)
    }
  })
  const arrange = (next: RemoteHomeLayout) => {
    setLayout(next)
    writeRemoteHomeLayout(form(), next)
  }
  return { layout, arrange }
}
