import {
  SESSION_SLEEP_CHOICES,
  SESSION_SLEEP_SUGGESTED,
  sessionSleepLabel,
  sessionSleepMinutes,
  setSessionSleepMinutes,
  subscribeSessionSleepMinutes,
  type SessionSleepMinutes,
} from '@adea-ai/dev-view/sleep-preference'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { createSignal, onCleanup } from 'solid-js'

/**
 * Settings › Agents › Sessions: how long a finished agent in a session that is not on screen waits
 * before it is put to sleep (adea#394). Off unless the person chooses a time.
 */
export function SessionSleepSetting() {
  const [minutes, setMinutes] = createSignal(sessionSleepMinutes())
  onCleanup(subscribeSessionSleepMinutes(() => setMinutes(sessionSleepMinutes())))
  return (
    <SettingsRow
      label="Sleep idle agents"
      help="A session's agent that finished its turn and has not been used for this long is stopped to free memory, while its session is not on screen. Opening the session reopens the same conversation. Agents that are working, waiting for you, or cannot reopen their conversation stay awake. Kept on this computer."
    >
      <NativeSelect
        aria-label="Sleep idle agents"
        size="sm"
        value={String(minutes())}
        options={SESSION_SLEEP_CHOICES.map((choice) => ({
          value: String(choice),
          label:
            choice === SESSION_SLEEP_SUGGESTED
              ? `${sessionSleepLabel(choice)} (suggested)`
              : sessionSleepLabel(choice),
        }))}
        onChange={(event) =>
          setSessionSleepMinutes(Number(event.currentTarget.value) as SessionSleepMinutes)
        }
      />
    </SettingsRow>
  )
}
