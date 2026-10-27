import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const phase = process.argv[2]
writeFileSync(join(process.env.PROBE_DIR, phase), 'started')
if (process.env.PROBE_FAIL === phase) process.exit(23)
if (process.env.PROBE_SIGNAL === phase) process.kill(process.pid, 'SIGTERM')
