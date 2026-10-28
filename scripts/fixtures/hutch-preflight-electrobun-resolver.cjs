const { writeFileSync, readFileSync } = require('node:fs')
const { join } = require('node:path')

const electrobunVersion = '2.0.1'
const hutchVersion = '0.24.3'

function increment(path) {
  let count = 0
  try {
    count = Number(readFileSync(path, 'utf8')) || 0
  } catch {}
  writeFileSync(path, String(count + 1))
  return count + 1
}

exports.ELECTROBUN_VERSION = electrobunVersion
exports.PAIRED_HUTCH_VERSION = hutchVersion
exports.environmentWithPairedDefaults = (environment) => ({ ...environment })
exports.downloadedHutchRoot = (environment) =>
  join(environment.HUTCH_HOME, 'npm/electrobun/2.0.1/linux-x64')
exports.hutchBinaryVersion = () => hutchVersion
exports.resolveHutchBinary = async ({ environment, installHutch }) => {
  const mode = process.env.ADEA_TEST_RESOLVER_MODE
  const statePath = process.env.ADEA_TEST_RESOLVER_STATE
  const attempt = statePath ? increment(statePath) : 1

  if (mode === 'stall-once' && attempt === 1) {
    if (process.env.ADEA_TEST_RESOLVER_STARTED)
      writeFileSync(process.env.ADEA_TEST_RESOLVER_STARTED, String(process.pid))
    setInterval(() => {}, 1_000)
    await new Promise(() => {})
  }
  if (mode === 'stall-always') {
    if (process.env.ADEA_TEST_RESOLVER_STARTED)
      writeFileSync(process.env.ADEA_TEST_RESOLVER_STARTED, String(process.pid))
    setInterval(() => {}, 1_000)
    await new Promise(() => {})
  }
  if (mode === 'paired-failure') {
    const assetError = new Error('fixture paired artifact download failed')
    try {
      await installHutch({ channel: 'production' })
    } catch (error) {
      throw new Error(`${assetError.message}; ${error.message}`, { cause: error })
    }
    if (process.env.ADEA_TEST_GLOBAL_INSTALL_STARTED)
      writeFileSync(process.env.ADEA_TEST_GLOBAL_INSTALL_STARTED, 'started')
    throw assetError
  }

  return join(exports.downloadedHutchRoot(environment), 'bin', 'hutch')
}
