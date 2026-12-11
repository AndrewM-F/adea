import { expect, test } from 'bun:test'
import { transform } from '@solidjs/compiler'

import { HOST_MODULES } from '../../src/host-modules'
import { SHARED_MODULE_EXPORTS } from '../../src/shared-module-exports'
import { SHARED_MODULE_SPECIFIERS } from '../../src/shared-modules'

/** These modules keep selected host-only or unused exports out of the installed-app bridge. */
const CURATED = new Set(['solid-js', '@solidjs/web', '@lucide/solid', '@adea-ai/app-sdk'])

test('an installed module has no SDK mutations for the shell registry', () => {
  const sdk = HOST_MODULES['@adea-ai/app-sdk']
  expect(sdk.registeredApps).toBeFunction()
  expect(sdk.registerApps).toBeUndefined()
  expect(sdk.unregisterApp).toBeUndefined()
})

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

// What an installed app's JSX compiles to must be shared: Solid's compiler imports its DOM helpers
// from @solidjs/web by name, and a missing one fails the app's build (class={props.class} needs
// readShallow, and other bindings heldRead).
const APP_VIEW = `
import { For, Show } from 'solid-js'
export function View(props: {
  class?: string
  items: string[]
  url?: string
  style: Record<string, string>
  onPick: () => void
}) {
  let frame!: HTMLIFrameElement
  return (
    <div class={props.class} style={props.style} {...props} onClick={props.onPick}>
      <Show when={props.url} fallback={<p>none</p>}>
        {(url) => <iframe ref={frame} title="x" src={url()} style={{ inset: 0 }} />}
      </Show>
      <For each={props.items}>{(item) => <span data-item={item}>{item}</span>}</For>
      <svg class={props.class} width={props.items.length} viewBox="0 0 24 24">
        <path d="M0 0" />
      </svg>
      <input value={props.url ?? ''} onInput={() => undefined} />
    </div>
  )
}
`

test('every @solidjs/web helper the compiler emits for an app view is shared', () => {
  const { code } = transform(APP_VIEW, { filename: 'view.tsx', generate: 'dom' })
  const helpers = [...code.matchAll(/import \{ (\w+) as [\w$]+ \} from "@solidjs\/web"/g)].map(
    (match) => match[1]!
  )
  expect(helpers).toContain('readShallow')
  for (const name of helpers) expect(SHARED_MODULE_EXPORTS['@solidjs/web']).toContain(name)
})
