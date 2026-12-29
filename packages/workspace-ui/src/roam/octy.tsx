import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'

import { ConversationAvatar } from '../conversation-avatar'

/** Octy, over its replies: the same as over every other agent's. */
export const OCTY = {
  name: 'Octy',
  avatar: () => <ConversationAvatar kind="agent" avatarRef={OCTY_FACE_SRC} />,
} as const
