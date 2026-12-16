// One native observation supplies both identity and metrics. A separate metric
// query could sample a replacement process after the terminal's PID was reused.
import { createHash } from 'node:crypto'

import type { ProcessRecord } from '../../../../../../packages/types/src/dev-runtime'
import { captureOutput } from '../../supervision/capture'
import type { ResourceSample } from './metrics'
import { parseCpuSeconds, SAMPLE_MAX_PIDS } from './sample-processes'

export type TerminalProcessObservation = Readonly<{
  record: ProcessRecord
  sample: ResourceSample
}>

type NativeTerminalProcess = Readonly<{
  parentPid: number
  group: string
  started: string
  executable: string
  sample: ResourceSample
}>

const PS_ROW =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.+?)\s*$/

export async function observeNativeTerminalProcesses(
  pids: readonly number[]
): Promise<ReadonlyMap<number, NativeTerminalProcess>> {
  const rows = new Map<number, NativeTerminalProcess>()
  for (let offset = 0; offset < pids.length; offset += SAMPLE_MAX_PIDS) {
    const selected = new Set(pids.slice(offset, offset + SAMPLE_MAX_PIDS))
    const { stdout } = await captureOutput(
      [
        '/usr/bin/env',
        'LC_ALL=C',
        '/bin/ps',
        '-ww',
        '-o',
        'pid=,ppid=,pgid=,time=,rss=,lstart=,comm=',
        '-p',
        [...selected].join(','),
      ],
      { timeoutMs: 5_000, maxBytes: 256 * 1024 }
    )
    for (const line of stdout.split('\n')) {
      const match = PS_ROW.exec(line)
      if (!match) continue
      const [, rawPid, parent, group, time, rss, started, path] = match
      const pid = Number(rawPid)
      const residentBytes = Number(rss) * 1024
      const cpuSeconds = parseCpuSeconds(time ?? '')
      if (
        !selected.has(pid) ||
        !started ||
        !group ||
        !path ||
        !Number.isSafeInteger(residentBytes) ||
        cpuSeconds === undefined
      )
        continue
      rows.set(pid, {
        parentPid: Number(parent),
        group,
        started,
        executable: `sha256:${createHash('sha256').update(path).digest('hex')}`,
        sample: { pid, cpuSeconds, residentBytes },
      })
    }
  }
  return rows
}
