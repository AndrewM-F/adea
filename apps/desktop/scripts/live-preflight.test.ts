import { describe, expect, test } from 'bun:test'

import { bundlePids, isDurableHerdrProcess, staleInstancePids } from './live-preflight.ts'

describe('live-preflight herdr-core preservation', () => {
  const bundle =
    '/Users/amf/Developer/Adea/Adea (Dev)/apps/desktop/shell/build.noindex/dev-macos-arm64/Adea (Dev).app'

  const samplePs = [
    `  100     1 ${bundle}/Contents/MacOS/launcher`,
    `  101   100 ${bundle}/Contents/Resources/app/herdr-core/herdr-core connect`,
    `  102     1 ${bundle}/Contents/Resources/app/herdr-core/herdr-core serve`,
    `  103   102 ${bundle}/Contents/Resources/app/herdr-core/herdr-core hold --socket /tmp/holder.sock`,
    `  104     1 /Applications/ADEs/Adea (Dev).app/Contents/Resources/run-dev.sh`,
  ].join('\n')

  test('identifies durable herdr-core serve and hold processes only', () => {
    expect(
      isDurableHerdrProcess(`${bundle}/Contents/Resources/app/herdr-core/herdr-core serve`)
    ).toBe(true)
    expect(
      isDurableHerdrProcess(
        `${bundle}/Contents/Resources/app/herdr-core/herdr-core hold --socket /tmp/holder.sock`
      )
    ).toBe(true)
    expect(
      isDurableHerdrProcess(`${bundle}/Contents/Resources/app/herdr-core/herdr-core connect`)
    ).toBe(false)
    expect(isDurableHerdrProcess(`${bundle}/Contents/MacOS/launcher`)).toBe(false)
  })

  test('bundlePids reaps shell and connect helper without touching herdr-core serve or hold', () => {
    const pids = bundlePids({
      run: () => ({ status: 0, output: samplePs }),
      checkout: '/repo',
    })
    expect(pids).toEqual([100, 101])
  })

  test('staleInstancePids reaps stale shell and connect helper without touching herdr-core serve or hold', () => {
    const pids = staleInstancePids([
      { pid: 100, ppid: 1, command: `${bundle}/Contents/MacOS/launcher` },
      {
        pid: 101,
        ppid: 100,
        command: `${bundle}/Contents/Resources/app/herdr-core/herdr-core connect`,
      },
      {
        pid: 102,
        ppid: 1,
        command: `${bundle}/Contents/Resources/app/herdr-core/herdr-core serve`,
      },
      {
        pid: 103,
        ppid: 102,
        command: `${bundle}/Contents/Resources/app/herdr-core/herdr-core hold --socket /tmp/holder.sock`,
      },
    ])
    expect(pids).toEqual([100, 101])
  })
})
