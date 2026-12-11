import { defineApp, view } from '@adea-ai/app-sdk/define'
import { Code2 } from '@lucide/solid'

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
  keywords: ['terminal', 'projects', 'worktrees', 'files'],
})
