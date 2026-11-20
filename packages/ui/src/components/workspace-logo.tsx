import type { ComponentProps } from '@solidjs/web'

import { OCTY_FACE_SRC } from '../lib/octy'

type WorkspaceLogoProps = Pick<ComponentProps<'img'>, 'class'> & {
  /** Booleanish, as in Solid 1: `true` or `'true'` marks the logo decorative. */
  'aria-hidden'?: boolean | 'true' | 'false'
}

/**
 * The Adea mark drawn inside the app (the rail, dialogs): Octy on a transparent
 * background, so it sits on any theme without a tile to match. The user's Dock
 * icon pick never changes it.
 */
export function WorkspaceLogo(props: WorkspaceLogoProps) {
  // Booleanish: `true` and `'true'` hide the mark. Solid 2 drops a boolean `false` attribute, so the value is
  // written as a string to keep an explicit `aria-hidden="false"` on the element.
  const hidden = () => props['aria-hidden']
  const decorative = () => hidden() === true || hidden() === 'true'
  return (
    <img
      src={OCTY_FACE_SRC}
      alt={decorative() ? '' : 'ADEA'}
      aria-hidden={hidden() === undefined ? undefined : decorative() ? 'true' : 'false'}
      class={`${props.class ?? ''} object-contain`}
      draggable={false}
    />
  )
}
