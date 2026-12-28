// The machines paired directly with `adea serve --listen` (pi-device/direct-machines.ts), as the local
// agent asks for them: the person's choice in Settings › Machines, and the ones an agent can name.
import type { DirectMachines } from '../pi-device/direct-machines'
import type { DirectLeadHost } from './service'

/** The direct host the local agent asks for, over the store of paired machines. */
export function directLeadHost(
  direct: Pick<DirectMachines, 'chosen' | 'usable' | 'list'>
): DirectLeadHost {
  return {
    chosen: () => direct.chosen(),
    // The machines an agent's profile can name, by the name the person gave each one.
    machines: () =>
      direct.list().map((machine) => ({
        id: machine.id,
        name: machine.name,
        usable: direct.usable(machine.id),
      })),
  }
}
