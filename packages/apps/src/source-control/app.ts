import { defineApp, view } from '@adea-ai/app-sdk/define'
import { GitBranch, GitPullRequest } from '@lucide/solid'

import '../services'
import { shellPage } from '../settings/pages'

export const sourceControlApp = defineApp({
  id: 'source-control',
  name: 'Source control',
  description: 'Pull requests across your projects.',
  icon: GitBranch,
  surface: 'dev',
  layout: { sidebar: true, utilities: false },
  main: view(() => import('./view'), 'SourceControlView'),
  settingsPages: [
    shellPage({
      id: 'source-control',
      label: 'Source control',
      group: 'Agents & input',
      icon: GitBranch,
      description: 'Agent branches and worktrees.',
    }),
  ],
  widgets: [
    {
      id: 'pull-requests',
      title: 'Pull requests',
      icon: GitPullRequest,
      defaultShown: true,
      defaultColumn: 0,
      body: view(() => import('./widget'), 'PullRequestsWidget'),
    },
  ],
  keywords: ['git', 'pull requests', 'reviews', 'github', 'gitlab'],
})
