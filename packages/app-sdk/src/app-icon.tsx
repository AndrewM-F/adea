/**
 * An installed app's icon, kept from taking ADEA down with it: the shell draws icons in the rail, the
 * App Library, Settings and Home, outside the app's own view. One that throws becomes the package
 * glyph.
 */
import { Package } from '@lucide/solid'
import { createComponent } from '@solidjs/web'
import { Errored } from 'solid-js'

import type { AppIcon } from './define'

export function guardedIcon(icon: AppIcon): AppIcon {
  return (props) => (
    <Errored fallback={() => <Package {...props} />}>{createComponent(icon, props)}</Errored>
  )
}
