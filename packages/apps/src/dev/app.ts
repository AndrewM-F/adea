import { defineApp } from '@adea-ai/app-sdk/define'
import { Code2 } from '@lucide/solid'

/** Projects, worktrees and terminals. Drawn by the shell (DevWorkspace) while it moves onto the SDK. */
export const devApp = defineApp({
  id: 'dev',
  name: 'Dev',
  railLabel: 'Dev view',
  description: 'Projects, worktrees, terminals and developer tools.',
  icon: Code2,
  surface: 'dev',
  layout: { sidebar: true, utilities: true },
  defaultEnabled: true,
  shellDrawn: true,
  keywords: ['terminal', 'projects', 'worktrees', 'files'],
})
