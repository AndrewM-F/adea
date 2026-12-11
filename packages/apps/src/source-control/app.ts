import { defineApp, view } from '@adea-ai/app-sdk/define'
import { GitBranch } from '@lucide/solid'

export const sourceControlApp = defineApp({
  id: 'source-control',
  name: 'Source control',
  description: 'Pull requests across your projects.',
  icon: GitBranch,
  surface: 'dev',
  layout: { sidebar: true, utilities: false },
  main: view(() => import('./view'), 'SourceControlView'),
  keywords: ['git', 'pull requests', 'reviews', 'github', 'gitlab'],
})
