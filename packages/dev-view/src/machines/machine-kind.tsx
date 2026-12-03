/*
 * What kind of computer a machine is, as the person said: a label and an icon.
 * A machine nobody described is drawn as a server, which is what most SSH
 * hosts are. The icons are the sidebar host mark's, so a machine looks the
 * same in Settings and beside its folders.
 */
import type { MachineKind } from '@adea-ai/types/dev-runtime'
import { HostKindIcon } from '@adea-ai/workspace-nav/host-mark'

export const KIND_LABEL: Record<MachineKind, string> = {
  'this-computer': 'This computer',
  laptop: 'Laptop',
  desktop: 'Desktop',
  server: 'Server',
  cloud: 'Cloud',
}

export function KindIcon(props: { kind?: MachineKind | undefined }) {
  return (
    <span role="img" aria-label={KIND_LABEL[props.kind ?? 'server']} class="inline-flex">
      <HostKindIcon kind={props.kind} />
    </span>
  )
}
