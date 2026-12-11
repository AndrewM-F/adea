import { defineApp, fullWidth, view } from '@adea-ai/app-sdk/define'
import { ChartColumn } from '@lucide/solid'

import '../services'

export const usageApp = defineApp({
  id: 'usage',
  name: 'Usage',
  description: 'Tokens and cost for agents on this Mac.',
  icon: ChartColumn,
  surface: 'dev',
  layout: fullWidth,
  main: view(() => import('./view'), 'UsageView'),
  // Turning Usage off also clears its saved results.
  onDisabled: async ({ devRuntime }) => {
    if (!devRuntime) return
    const { turnOffUsage } = await import('@adea-ai/dev-view/usage-app')
    await turnOffUsage(devRuntime)
  },
  keywords: ['tokens', 'cost', 'ccusage'],
})
