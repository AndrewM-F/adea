import { describe, expect, test } from 'bun:test'

import { buildBom, hexFromSri, lockedPackages, npmPurl, stripJsonc } from './generate-sbom.mjs'

const SRI = `sha512-${Buffer.from('a'.repeat(64)).toString('base64')}`

function lock(packages: Record<string, readonly unknown[]>) {
  return { lockfileVersion: 2, packages }
}

describe('stripJsonc', () => {
  test('drops the trailing commas bun writes and keeps the document parseable', () => {
    const text = '{\n  "a": 1,\n  "b": [1, 2,],\n}\n'
    expect(JSON.parse(stripJsonc(text))).toEqual({ a: 1, b: [1, 2] })
  })

  test('leaves commas inside strings alone', () => {
    const text = '{"spec": "a,]", "list": ["x, y",],}'
    expect(JSON.parse(stripJsonc(text))).toEqual({ spec: 'a,]', list: ['x, y'] })
  })

  test('keeps escaped quotes inside strings from ending the string early', () => {
    const text = '{"spec": "quote \\" and, comma",}'
    expect(JSON.parse(stripJsonc(text))).toEqual({ spec: 'quote " and, comma' })
  })
})

describe('npmPurl', () => {
  test('encodes the scope sigil and keeps the separator', () => {
    expect(npmPurl('@adea-ai/ui', '0.177.18')).toBe('pkg:npm/%40adea-ai/ui@0.177.18')
  })

  test('leaves unscoped names readable', () => {
    expect(npmPurl('effect', '4.1.7')).toBe('pkg:npm/effect@4.1.7')
  })
})

describe('hexFromSri', () => {
  test('converts the registry base64 digest to the hex CycloneDX asks for', () => {
    const hex = hexFromSri(SRI)
    expect(hex).toHaveLength(128)
    expect(hex).toMatch(/^[0-9a-f]+$/)
  })

  test('refuses anything that is not a sha512 integrity', () => {
    expect(hexFromSri('sha1-abc=')).toBeUndefined()
    expect(hexFromSri('')).toBeUndefined()
  })
})

describe('lockedPackages', () => {
  test('reads name, version and integrity out of a lockfile entry', () => {
    const packages = lockedPackages(
      lock({ effect: ['effect@4.1.7', '', {}, SRI], 'left-pad': ['left-pad@1.3.0', '', {}, SRI] })
    )
    expect(packages).toEqual([
      { name: 'effect', version: '4.1.7', integrity: SRI },
      { name: 'left-pad', version: '1.3.0', integrity: SRI },
    ])
  })

  test('skips workspace links and entries with no registry integrity', () => {
    const packages = lockedPackages(
      lock({
        adea: ['adea@workspace:apps/web', {}],
        local: ['local@1.0.0', {}],
        real: ['real@2.0.0', '', {}, SRI],
      })
    )
    expect(packages).toEqual([{ name: 'real', version: '2.0.0', integrity: SRI }])
  })

  test('handles a scoped name, where the version separator is not the first at-sign', () => {
    const packages = lockedPackages(lock({ scoped: ['@adea-ai/ui@0.177.18', '', {}, SRI] }))
    expect(packages).toEqual([{ name: '@adea-ai/ui', version: '0.177.18', integrity: SRI }])
  })
})

describe('buildBom', () => {
  const manifest = { name: 'adea', version: '0.153.0', license: 'Apache-2.0' }

  test('describes the root component and every locked package', () => {
    const bom = buildBom({
      lock: lock({ effect: ['effect@4.1.7', '', {}, SRI] }),
      manifest,
    })
    expect(bom.bomFormat).toBe('CycloneDX')
    expect(bom.specVersion).toBe('1.5')
    expect(bom.metadata.component).toMatchObject({
      name: 'adea',
      version: '0.153.0',
      licenses: [{ license: { id: 'Apache-2.0' } }],
    })
    expect(bom.components).toHaveLength(1)
    expect(bom.components[0]).toMatchObject({
      type: 'library',
      name: 'effect',
      version: '4.1.7',
      purl: 'pkg:npm/effect@4.1.7',
      'bom-ref': 'pkg:npm/effect@4.1.7',
    })
    expect(bom.components[0].hashes?.[0]?.alg).toBe('SHA-512')
  })

  test('is deterministic, so the artifact diffs only when the lock changes', () => {
    const one = buildBom({ lock: lock({ effect: ['effect@4.1.7', '', {}, SRI] }), manifest })
    const two = buildBom({ lock: lock({ effect: ['effect@4.1.7', '', {}, SRI] }), manifest })
    expect(JSON.stringify(one)).toBe(JSON.stringify(two))
    expect(JSON.stringify(one)).not.toContain('timestamp')
  })
})
