import type { RoamAgentMessagesOps } from '@adea-ai/types/roam/agent-messages'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'
import { createMemo } from 'solid-js'

import type { RoamViewProps } from './areas'
import { RoamSessionAgentMessages } from './session-agent-messages'
import { followRoamOp } from './session-follow'

/** The messages beside a conversation, read again whenever something happened in the session. */
export function RoamAgentMessagesView(props: RoamViewProps<RoamAgentMessagesOps & RoamSessionOps>) {
  const sessions = followRoamOp(
    () => props.roam,
    'sessions.list',
    () => ({})
  )
  // The list also changes for every other session; only this one's changes are worth a read.
  const touched = createMemo(
    () => sessions.value()?.sessions.find(({ id }) => id === props.session)?.touchedAt ?? 0
  )
  return <RoamSessionAgentMessages roam={props.roam} session={props.session} revision={touched()} />
}
