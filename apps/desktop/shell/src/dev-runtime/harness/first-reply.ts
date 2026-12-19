// The host's time-to-first-reply recorder (adea#449). Traces stay on this machine: in memory, and
// in a local JSONL file under the app's data folder only when `ADEA_FIRST_REPLY_TRACE=1`. A trace
// holds phase offsets and enumerated dimensions only (first-reply-latency.ts), never prompt or
// reply text, paths or credentials, and nothing here sends one anywhere.
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  createFirstReplyRecorder,
  type FirstReplyRecorder,
} from '../../../../../../packages/types/src/first-reply-latency'

export const FIRST_REPLY_TRACE_FILE = join('dev-runtime', 'harness', 'first-reply-traces.jsonl')

export function createHostFirstReplyRecorder(input: {
  dataDir: string
  env?: Readonly<Record<string, string | undefined>>
}): FirstReplyRecorder {
  const enabled = (input.env ?? process.env)['ADEA_FIRST_REPLY_TRACE'] === '1'
  const file = join(input.dataDir, FIRST_REPLY_TRACE_FILE)
  if (!enabled) return createFirstReplyRecorder()
  return createFirstReplyRecorder({
    onEnded: (trace) => {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      appendFileSync(file, `${JSON.stringify(trace)}\n`, { mode: 0o600 })
    },
  })
}
