// Encrypted folder sync, tried as a whole: simulated machines on a server that drops, repeats,
// loses and garbles, killed and restarted at random, with people editing meanwhile. Each case is a
// fixed set of seeds; a failure names its seed, which replays with `simulatePiSync({ seed, trace })`.
import { expect, test } from 'bun:test'

import { simulatePiSync, type SimulationOptions } from './support/pi-sync-simulation'

const rough = { faults: 0.1, kills: 0.03, editsDuringRequests: 0.05, machines: 3 }

const cases: Record<string, Omit<SimulationOptions, 'seed'>> = {
  'on a good connection': { machines: 3, editsDuringRequests: 0.1 },
  'with faults, kills and edits during a round': rough,
  'while the log is compacted': { ...rough, compaction: true, steps: 60 },
  'with clocks four minutes off': { ...rough, skews: [240_000, -240_000, 0] },
}

for (const [name, options] of Object.entries(cases))
  test(`no change is lost ${name}`, async () => {
    const lost: string[] = []
    for (let seed = 1; seed <= 3; seed += 1) {
      const { problems } = await simulatePiSync({ ...options, seed })
      // A version that comes back beside the newer one is untidy; content that is gone is not.
      for (const problem of problems)
        if (!problem.includes('brought back')) lost.push(`seed ${seed}: ${problem}`)
    }
    expect(lost).toEqual([])
  }, 60_000)
