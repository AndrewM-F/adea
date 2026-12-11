import { expect, test } from 'bun:test'

import { HOST_MODULES } from '../../src/host-modules'
import { SHARED_MODULE_EXPORTS } from '../../src/shared-module-exports'
import { SHARED_MODULE_SPECIFIERS } from '../../src/shared-modules'

/** Solid and @solidjs/web offer their client API; the SDK modules offer everything. */
const CURATED = new Set(['solid-js', '@solidjs/web'])

test('the static export table covers every shared module', () => {
  expect(Object.keys(SHARED_MODULE_EXPORTS).toSorted()).toEqual(
    [...SHARED_MODULE_SPECIFIERS].toSorted()
  )
})

for (const specifier of SHARED_MODULE_SPECIFIERS) {
  test(`${specifier}: the table names real exports`, async () => {
    const real = (await import(specifier)) as Record<string, unknown>
    const names = Object.keys(real)
      .filter((name) => name !== 'default')
      .toSorted()
    if (CURATED.has(specifier))
      for (const name of SHARED_MODULE_EXPORTS[specifier]) expect(names).toContain(name)
    else expect([...SHARED_MODULE_EXPORTS[specifier]]).toEqual(names)
  })

  test(`${specifier}: the host shares exactly the table's names`, async () => {
    const real = (await import(specifier)) as Record<string, unknown>
    const shared = HOST_MODULES[specifier] as Record<string, unknown>
    expect(Object.keys(shared).toSorted()).toEqual([...SHARED_MODULE_EXPORTS[specifier]].toSorted())
    for (const name of Object.keys(shared)) expect(shared[name]).toBe(real[name])
  })
}
