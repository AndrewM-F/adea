import { defineApp, view } from '@adea-ai/app-sdk/define'
import { Map } from '@lucide/solid'

import { threadsUtilities } from '../threads/region'

/**
 * Rooms and the spatial workspace, kept mounted once it has shown (its scene and map hold still
 * while hidden), with the open conversation's Threads on the right.
 */
export const virtualApp = defineApp({
  id: 'virtual',
  name: 'Virtual',
  railLabel: 'Virtual view',
  description: 'Rooms and the spatial workspace.',
  icon: Map,
  surface: 'virtual',
  layout: { sidebar: true, utilities: true },
  keepMounted: true,
  // The file keeps the name of the chunk the bundle budgets and the boot warm-up know.
  main: view(() => import('./workspace-shell'), 'VirtualView'),
  utilities: threadsUtilities,
  keywords: ['rooms', 'spatial', '3d'],
})
