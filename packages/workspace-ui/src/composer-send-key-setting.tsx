import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { createSignal, onCleanup } from 'solid-js'

import {
  composerSendKey,
  setComposerSendKey,
  subscribeComposerSendKey,
  type ComposerSendKey,
} from './composer-send-key'

/** Settings › Input & notifications › Composer: which key sends a message. */
export function ComposerSendKeySetting() {
  const [value, setValue] = createSignal<ComposerSendKey>(composerSendKey())
  onCleanup(subscribeComposerSendKey(() => setValue(composerSendKey())))
  const modifier = platformModifierKey()
  return (
    <SettingsRow
      label="Send messages with"
      help="With the second choice Enter starts a new line, so a long message can be written in peace. Applies to every composer on this device."
    >
      <NativeSelect
        aria-label="Send messages with"
        value={value()}
        options={[
          { value: 'enter', label: 'Enter' },
          { value: 'mod-enter', label: `${modifier}+Enter` },
        ]}
        onChange={(event) =>
          setComposerSendKey(event.currentTarget.value === 'mod-enter' ? 'mod-enter' : 'enter')
        }
      />
    </SettingsRow>
  )
}
