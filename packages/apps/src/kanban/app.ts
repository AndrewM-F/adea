import { defineApp, fullWidth } from '@adea-ai/app-sdk/define'
import { SquareKanban } from '@lucide/solid'

/** The task board, full width: the Agent app in its `board` mode, sharing its kept workspace. */
export const kanbanApp = defineApp({
  id: 'kanban',
  name: 'Kanban',
  description: 'Plan and track tasks on a full-width board.',
  icon: SquareKanban,
  surface: 'agent',
  layout: fullWidth,
  modeOf: { app: 'agent', mode: 'board' },
  keywords: ['tasks', 'board'],
})
