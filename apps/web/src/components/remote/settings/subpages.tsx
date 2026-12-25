import type { Component } from 'solid-js'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'

import lazyComponent from '../../lazy-component'
import { RemotePage } from '../shell/remote-page'

const lazy = (name: string, load: () => Promise<{ default: Component }>) =>
  lazyComponent(() => load().then((module) => module.default), {
    loading: () => <LoadingIndicator label={`Loading ${name}`} class="flex-1" />,
  })

// The theme editor and the voice engine load with their own page, never with Settings.
const Appearance = lazy('appearance', () => import('./appearance-page'))
const Voice = lazy('voice settings', () => import('./voice-page'))

export function AppearanceSettingsPage() {
  return (
    <RemotePage title="Appearance" back="/settings">
      <Appearance />
    </RemotePage>
  )
}

export function VoiceSettingsPage() {
  return (
    <RemotePage title="Voice" back="/settings">
      <Voice />
    </RemotePage>
  )
}
