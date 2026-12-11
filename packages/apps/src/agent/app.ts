import { defineApp, view } from '@adea-ai/app-sdk/define'
import { Bot } from '@lucide/solid'

import { threadsUtilities } from '../threads/region'

/**
 * Chat with agents: the conventional workspace, kept mounted once it has shown so a switch back
 * never rebuilds its sidebar, transcript and composer. Its search palette opens over every view.
 */
export const agentApp = defineApp({
  id: 'agent',
  name: 'Agent',
  railLabel: 'Agent view',
  description: 'Chat with your agents.',
  icon: Bot,
  surface: 'agent',
  layout: { sidebar: true, utilities: true },
  defaultEnabled: true,
  keepMounted: true,
  panels: ['search'],
  // The file keeps the name of the chunk the bundle budgets and the boot warm-up know.
  main: view(() => import('./conventional-workspace-entry'), 'AgentView'),
  utilities: threadsUtilities,
  keywords: ['chat', 'octy', 'conversations'],
})
