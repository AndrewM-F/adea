import { defineApp, view } from '@adea-ai/app-sdk/define'
import { Code2, SquareTerminal } from '@lucide/solid'

import { shellPage } from '../settings/pages'

/** Projects, worktrees and terminals: the Dev workspace, with Dev's utilities on the right. */
export const devApp = defineApp({
  id: 'dev',
  name: 'Dev',
  railLabel: 'Dev view',
  description: 'Projects, worktrees, terminals and developer tools.',
  icon: Code2,
  surface: 'dev',
  layout: { sidebar: true, utilities: true },
  defaultEnabled: true,
  main: () => import('./dev-app-view').then(({ loadDevView }) => loadDevView()),
  utilities: view(() => import('./dev-app-utilities'), 'DevUtilitiesView'),
  // Both open the Appearance panel on their tab; Settings lists them in the Appearance group.
  settingsPages: [
    shellPage({
      id: 'terminal',
      label: 'Terminal',
      group: 'Appearance',
      icon: SquareTerminal,
      description: 'Theme, font, shell and toolbar for terminals.',
    }),
    shellPage({
      id: 'code',
      label: 'Code',
      group: 'Appearance',
      icon: Code2,
      description: 'Theme, font and editor options for code.',
    }),
  ],
  keywords: ['terminal', 'projects', 'worktrees', 'files'],
})
