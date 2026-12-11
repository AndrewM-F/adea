import { defineApp } from '@adea-ai/app-sdk/define'
import { Map } from '@lucide/solid'

/** Rooms and the spatial workspace. Drawn by the shell (WorkspaceShell). */
export const virtualApp = defineApp({
  id: 'virtual',
  name: 'Virtual',
  railLabel: 'Virtual view',
  description: 'Rooms and the spatial workspace.',
  icon: Map,
  surface: 'virtual',
  layout: { sidebar: true, utilities: true },
  shellDrawn: true,
  keywords: ['rooms', 'spatial', '3d'],
})
