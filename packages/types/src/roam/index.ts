import type { RoamAgentMessagesOps } from './agent-messages'
import type { RoamCanvasOps } from './canvas'
import type { RoamCommandOps } from './commands'
import type { RoamConversationOps } from './conversation'
import type { RoamDiagnosticsOps } from './diagnostics'
import type { RoamDocumentOps } from './documents'
import type { RoamFilesOps } from './files'
import type { RoamInboxOps } from './inbox'
import type { RoamMachineOps } from './machines'
import type { RoamMcpOps } from './mcp'
import type { RoamMentionsOps } from './mentions'
import type { RoamModelToolsOps } from './model-tools'
import type { RoamPeopleOps } from './people'
import type { RoamPlaceOps } from './place'
import type { RoamPlaceOps as RoamPlacesOps } from './places'
import type { RoamPortsOps } from './ports'
import type { RoamPreferenceOps } from './preferences'
import type { RoamPromptOps } from './prompts'
import type { RoamProviderOps } from './providers'
import type { RoamReviewOps } from './reviews'
import type { RoamSearchOps } from './search'
import type { RoamSessionOps } from './sessions'
import type { RoamSpendOps } from './spend'
import type { RoamTerminalOps } from './terminals'
import type { RoamTurnOps } from './turns'
import type { RoamViewOps } from './views'
import type { RoamWidgetOps } from './widgets'

export * from './core'
export type * from './host'
export type * from './place'

/** Every area's operations. An area adds its interface here once its bridge operations are joined. */
export type RoamOps = RoamAgentMessagesOps &
  RoamCanvasOps &
  RoamCommandOps &
  RoamConversationOps &
  RoamDiagnosticsOps &
  RoamDocumentOps &
  RoamFilesOps &
  RoamInboxOps &
  RoamMachineOps &
  RoamMcpOps &
  RoamMentionsOps &
  RoamModelToolsOps &
  RoamPeopleOps &
  RoamPlaceOps &
  RoamPlacesOps &
  RoamPortsOps &
  RoamPreferenceOps &
  RoamPromptOps &
  RoamProviderOps &
  RoamReviewOps &
  RoamSearchOps &
  RoamSessionOps &
  RoamSpendOps &
  RoamTerminalOps &
  RoamTurnOps &
  RoamViewOps &
  RoamWidgetOps
