import { WORKSPACE_LANE } from './workspace-lane'

/**
 * The product a page belongs to. The deployed site is Octy, your personal agent away from your
 * desk; the desktop app (and local development, which still renders its workspace) is Adea.
 */
export const PRODUCT = WORKSPACE_LANE
  ? {
      name: 'Adea',
      description: 'A durable workspace for Projects, Agents, Tasks, and conversations',
    }
  : { name: 'Octy', description: 'Your personal agent, wherever you are.' }
