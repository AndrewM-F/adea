import type { AgentHqApiClient } from '@adea-ai/api-client'

/**
 * What the Tasks sidebar reads and writes: the workspace's Tasks (the board's records, and every
 * job the lead spun off), the lead turns that run them and wait on the person, the live turns whose
 * jobs it observes (which records them), each turn's progress, its child jobs, and the replies and
 * answers sent to them.
 */
export type AgentTasksPort = Pick<
  AgentHqApiClient,
  | 'listTasks'
  | 'completeTask'
  | 'setTaskFollowUp'
  | 'getAwaitingLeadTurns'
  | 'getActiveLeadTurns'
  | 'getChannelLeadTurns'
  | 'getLeadTurnStatus'
  | 'getLeadTurnChildren'
  | 'cancelLeadTurnChild'
  | 'leadTurnEvents'
  | 'leadSessionEvents'
  | 'messageLeadChild'
  | 'answerLeadQuestion'
  | 'answerLeadApproval'
> &
  Partial<Pick<AgentHqApiClient, 'hasLocalAgent'>>
