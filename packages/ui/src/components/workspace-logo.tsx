import type { ComponentProps } from 'solid-js'

import { OCTY_FACE_SRC } from '../lib/octy'

type WorkspaceLogoProps = Pick<ComponentProps<'img'>, 'class' | 'aria-hidden'>

/**
 * The Adea mark drawn inside the app (the rail, dialogs): Octy on a transparent
 * background, so it sits on any theme without a tile to match. The user's Dock
 * icon pick never changes it.
 */
export function WorkspaceLogo(props: WorkspaceLogoProps) {
  const decorative = () => props['aria-hidden'] === true || props['aria-hidden'] === 'true'
  return (
    <img
      src={OCTY_FACE_SRC}
      alt={decorative() ? '' : 'ADEA'}
      aria-hidden={props['aria-hidden']}
      class={`${props.class ?? ''} object-contain`}
      draggable={false}
    />
  )
}
