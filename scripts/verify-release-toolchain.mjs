import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
const require = createRequire(join(process.cwd(), 'package.json'))
const entry = require.resolve('electrobun/package.json')
if (JSON.parse(readFileSync(entry, 'utf8')).version !== '2.0.1')
  throw new Error('Release requires pinned Electrobun 2.0.1')
const resolver = readFileSync(join(dirname(entry), 'bin/resolve-hutch.cjs'), 'utf8')
if (!/const PAIRED_HUTCH_VERSION = ["']0\.24\.3["']/.test(resolver))
  throw new Error('Release requires paired official Hutch 0.24.3')
if (
  process.env.HUTCH_BIN ||
  process.env.HUTCH_CLI_BIN ||
  process.env.HUTCH_VERSION ||
  process.env.HUTCH_DEFAULT_CLI
)
  throw new Error('Release rejects external Hutch overrides')
console.log(
  'Pinned Electrobun 2.0.1 / official paired Hutch 0.24.3; resolver enforces the paired executable'
)
