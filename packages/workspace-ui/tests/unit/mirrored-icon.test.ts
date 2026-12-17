// A plugin card loads a logo only from the marketplace mirror (docs/privacy.md).
import { describe, expect, test } from 'bun:test'

import { mirroredIconUrl } from '../../src/mirrored-icon'

const MIRROR = 'https://gitlab.com/adea-ai/ade/plugins/-/raw/main/catalog-assets/'
const LEGACY_MIRROR = 'https://gitlab.com/adea-ai/ade/plugins/-/raw/catalog-assets/'
const FILE = 'icon-0123456789abcdef0123456789abcdef'

describe('mirrored plugin logos', () => {
  test.each(['png', 'svg', 'webp', 'ico'])('a mirrored .%s logo loads as is', (extension) => {
    const url = `${MIRROR}${FILE}.${extension}`
    expect(mirroredIconUrl(url)).toBe(url)
    expect(mirroredIconUrl(`${LEGACY_MIRROR}${FILE}.${extension}`)).toBe(url)
  })

  test.each([
    // Not a string, or not a URL.
    [undefined],
    [42],
    ['not a url'],
    // Another host, or the mirror's host spelled so a browser would go elsewhere.
    [`https://cdn.example/${FILE}.png`],
    [`https://www.google.com/s2/favicons?domain=gmail.com`],
    [`https://cdn.simpleicons.org/gmail`],
    [`http://gitlab.com/adea-ai/ade/plugins/-/raw/catalog-assets/${FILE}.png`],
    [`https://gitlab.com.tracker.io/adea-ai/ade/plugins/-/raw/catalog-assets/${FILE}.png`],
    [`https://gitlab.com@tracker.io/adea-ai/ade/plugins/-/raw/catalog-assets/${FILE}.png`],
    [`https://user:pass@gitlab.com/adea-ai/ade/plugins/-/raw/catalog-assets/${FILE}.png`],
    [`https://gitlab.com:8443/adea-ai/ade/plugins/-/raw/catalog-assets/${FILE}.png`],
    [`https://GITLAB.com/adea-ai/ade/plugins/-/raw/catalog-assets/${FILE}.png`],
    // Another project, branch or folder, or a path that resolves out of the mirror.
    [`https://gitlab.com/someone/else/-/raw/catalog-assets/${FILE}.png`],
    [`https://gitlab.com/adea-ai/ade/plugins/-/raw/main/${FILE}.png`],
    [`${MIRROR}../../../../../tracker/${FILE}.png`],
    [`${MIRROR}%2e%2e/${FILE}.png`],
    [`${MIRROR}sub\\..\\${FILE}.png`],
    [`${MIRROR}catalogs/${FILE}.png`],
    // Anything the mirror's file name scheme does not produce.
    [`${MIRROR}${FILE}.png?redirect=https://tracker.io`],
    [`${MIRROR}${FILE}.png#x`],
    [`${MIRROR}${FILE}.html`],
    [`${MIRROR}icon-1.png`],
    [`${MIRROR}catalog-latest.v1.json`],
  ])('refuses %p', (value) => {
    expect(mirroredIconUrl(value)).toBeUndefined()
  })
})
