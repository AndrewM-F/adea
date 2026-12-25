import { ClientOnly, createFileRoute } from '@tanstack/solid-router'

import { VoiceSettingsPage } from '../../../../components/remote/settings/subpages'

export const Route = createFileRoute('/_remote/settings/voice')({
  head: () => ({ meta: [{ title: 'Voice | Octy' }] }),
  // Browser only, like the frame around it: the server build drops ClientOnly children.
  component: () => (
    <ClientOnly>
      <VoiceSettingsPage />
    </ClientOnly>
  ),
})
