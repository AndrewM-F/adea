import { removeSessionPushDevices, type AgentHqDatabase } from '@adea-ai/db'

/**
 * A sign-in that ended, here or from another device, also ends notifications on the phone or
 * browser it belonged to. The sign-out itself never fails for it: an old device is only told that
 * something happened, never what, and asking needs the session that is gone.
 */
export const endSessionPush =
  (database: () => AgentHqDatabase) =>
  async (sessionId: string): Promise<void> => {
    try {
      await removeSessionPushDevices(database(), sessionId)
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'push_session_end_failure',
          name: error instanceof Error ? error.name : 'unknown',
        })
      )
    }
  }
