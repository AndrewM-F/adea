import { view } from '@adea-ai/app-sdk/define'

/**
 * The open conversation's Threads, the right utilities of Agent and Virtual. One loader for both,
 * so the panel loads once and stays as it is when the open app changes between them.
 */
export const threadsUtilities = view(() => import('./agent-threads'), 'AgentThreadsView')
