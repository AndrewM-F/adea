import { defineApp, fullWidth } from '@adea-ai/app-sdk/define'
import { SquareKanban } from '@lucide/solid'

/** The task board. Drawn by the shell (the Agent view's board mode) while it moves onto the SDK. */
export const kanbanApp = defineApp({
  id: 'kanban',
  name: 'Kanban',
  description: 'Plan and track tasks on a full-width board.',
  icon: SquareKanban,
  surface: 'agent',
  layout: fullWidth,
  shellDrawn: true,
  keywords: ['tasks', 'board'],
})
