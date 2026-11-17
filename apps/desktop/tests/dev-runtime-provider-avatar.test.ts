import { describe, expect, test } from 'bun:test'

import { avatarUrl } from '../shell/src/dev-runtime/github/untrusted'

describe('provider avatars', () => {
  test('only https images pass; GitLab upload paths resolve against the host', () => {
    expect(avatarUrl('https://avatars.githubusercontent.com/u/1?v=4')).toBe(
      'https://avatars.githubusercontent.com/u/1?v=4'
    )
    expect(avatarUrl('/uploads/-/system/user/avatar/1/avatar.png', 'gitlab.com')).toBe(
      'https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png'
    )
    expect(avatarUrl('http://example.com/a.png')).toBeUndefined()
    expect(avatarUrl('javascript:alert(1)')).toBeUndefined()
    expect(avatarUrl('data:image/png;base64,AAAA')).toBeUndefined()
    expect(avatarUrl('//evil.example/a.png', 'gitlab.com')).toBeUndefined()
    expect(avatarUrl('/relative.png')).toBeUndefined()
    expect(avatarUrl(42)).toBeUndefined()
  })
})
