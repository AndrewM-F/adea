import { defineApp, fullWidth, view } from '@adea-ai/app-sdk/define'
import { Palette } from '@lucide/solid'

export const designApp = defineApp({
  id: 'design',
  name: 'Design',
  description: 'Claude Design, Figma and Canva canvases your agents can work on.',
  icon: Palette,
  surface: 'dev',
  layout: fullWidth,
  main: view(() => import('./design-app-view'), 'DesignView'),
  keywords: ['figma', 'canva', 'canvas', 'mcp'],
})
