import { defineApp, fullWidth, view } from '@adea-ai/app-sdk/define'
import { LayoutGrid } from '@lucide/solid'

import '../services'

/**
 * The App Library: every app, to add to the rail, reorder, open, install or remove. Part of the
 * frame (the rail's library button opens it), so it never lists itself.
 */
export const libraryApp = defineApp({
  id: 'library',
  name: 'App Library',
  description: 'Add, arrange, install and remove apps.',
  icon: LayoutGrid,
  surface: 'agent',
  layout: fullWidth,
  system: true,
  main: view(() => import('./app-library-view'), 'AppLibraryView'),
  keywords: ['apps', 'install', 'add-ons'],
})
