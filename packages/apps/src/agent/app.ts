import { defineApp } from '@adea-ai/app-sdk/define'
import { Bot } from '@lucide/solid'

/** Chat with agents. Drawn by the shell (conventional workspace) while it moves onto the SDK. */
export const agentApp = defineApp({
  id: 'agent',
  name: 'Agent',
  railLabel: 'Agent view',
  description: 'Chat with your agents.',
  icon: Bot,
  surface: 'agent',
  layout: { sidebar: true, utilities: true },
  defaultEnabled: true,
  shellDrawn: true,
  keywords: ['chat', 'octy', 'conversations'],
})
