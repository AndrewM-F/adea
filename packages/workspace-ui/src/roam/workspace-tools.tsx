// What a workspace's Roam agents may use and are told, as one part of its settings.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamMcpOps } from '@adea-ai/types/roam/mcp'
import type { RoamPromptOps } from '@adea-ai/types/roam/prompts'

import { RoamMcpSettings } from './mcp-settings'
import { RoamPromptsSettings } from './prompts-settings'

export function RoamWorkspaceTools(props: { roam: RoamConnection<RoamMcpOps & RoamPromptOps> }) {
  return (
    <>
      <RoamMcpSettings roam={props.roam} />
      <RoamPromptsSettings roam={props.roam} />
    </>
  )
}
