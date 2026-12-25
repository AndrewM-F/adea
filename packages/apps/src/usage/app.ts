import { defineApp, fullWidth, view } from '@adea-ai/app-sdk/define'
import { ChartColumn, Gauge } from '@lucide/solid'

import '../services'

export const usageApp = defineApp({
  id: 'usage',
  name: 'Usage',
  description: 'Tokens and cost for agents on this computer.',
  icon: ChartColumn,
  surface: 'dev',
  layout: fullWidth,
  main: view(() => import('./view'), 'UsageView'),
  widgets: [
    {
      id: 'usage',
      title: 'Usage left',
      icon: Gauge,
      defaultShown: true,
      defaultColumn: 0,
      body: view(() => import('./widget'), 'UsageWidget'),
    },
  ],
  // Turning Usage off also clears its saved results.
  onDisabled: async ({ devRuntime }) => {
    if (!devRuntime) return
    const { turnOffUsage } = await import('@adea-ai/dev-view/usage-app')
    await turnOffUsage(devRuntime)
  },
  keywords: ['tokens', 'cost', 'ccusage'],
})
