import { describe, expect, test } from 'bun:test'
import {
  isPrincipalRef,
  isSealedMessageBody,
  isSidebarGroupMode,
  isUserPrincipalRef,
  isWorkspaceAccent,
  isWorkspaceLogoIconKey,
  isWorkspaceLogoImage,
  sidebarGroupModes,
  WORKSPACE_LOGO_IMAGE_MAX_LENGTH,
  workspaceAccentIds,
} from '../src/index'
import {
  isOctySpendCap,
  OCTY_DEFAULT_SPEND_CAP_USD,
  OCTY_SPEND_ALERT_SHARE,
  OCTY_SPEND_CAP_PRESETS_USD,
  hasSpendCap,
  spendCapAmount,
} from '../src/octy-spend-cap'

describe('public workspace primitive guards', () => {
  test.each([
    ['user', 'userId'],
    ['service', 'serviceId'],
    ['runtime_node', 'runtimeNodeId'],
    ['agent', 'agentId'],
    ['worker', 'workerId'],
    ['system', 'systemId'],
  ] as const)('binds %s to its exact identity field', (kind, key) => {
    const valid = { kind, [key]: 'fixture-id' }
    expect(isPrincipalRef(valid)).toBe(true)
    expect(isPrincipalRef({ kind, [key]: '  ' })).toBe(false)
    expect(isPrincipalRef({ kind, [key]: 42 })).toBe(false)
    expect(isPrincipalRef({ ...valid, permission: 'workspace.delete' })).toBe(false)
    expect(isPrincipalRef({ kind, wrongId: 'fixture-id' })).toBe(false)
    if (isPrincipalRef(valid)) expect(isUserPrincipalRef(valid)).toBe(kind === 'user')
  })

  test('refuses unsupported principals and malformed input without granting a fallback identity', () => {
    for (const value of [
      null,
      undefined,
      'user',
      {},
      [],
      { kind: 'unknown', userId: 'fixture-id' },
      { kind: 'user' },
    ])
      expect(isPrincipalRef(value)).toBe(false)
  })

  test('accepts only the persisted sidebar modes without coercion', () => {
    for (const mode of sidebarGroupModes) expect(isSidebarGroupMode(mode)).toBe(true)
    for (const value of ['Project', ' project ', '', 'all', null, 0, {}])
      expect(isSidebarGroupMode(value)).toBe(false)
  })

  test('accepts theme accents and exact lowercase RGB storage values', () => {
    for (const accent of workspaceAccentIds) expect(isWorkspaceAccent(accent)).toBe(true)
    for (const color of ['#000000', '#abcdef', '#123456'])
      expect(isWorkspaceAccent(color)).toBe(true)
    for (const value of ['#ABCDEF', '#fff', '#12345678', 'rgb(0,0,0)', '', 'red', null, 42])
      expect(isWorkspaceAccent(value)).toBe(false)
  })

  test('accepts lowercase hyphenated icon keys and refuses everything else', () => {
    for (const key of ['box', 'git-branch', 'a1', 'x'.padEnd(32, 'y')])
      expect(isWorkspaceLogoIconKey(key)).toBe(true)
    for (const value of [
      'Box',
      '1box',
      '-box',
      'box_',
      'has space',
      '',
      'x'.padEnd(33, 'y'),
      null,
      4,
    ])
      expect(isWorkspaceLogoIconKey(value)).toBe(false)
  })

  test('accepts only bounded webp and png data URLs as image marks', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    expect(isWorkspaceLogoImage(png)).toBe(true)
    expect(isWorkspaceLogoImage('data:image/webp;base64,UklGRg==')).toBe(true)
    for (const value of [
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:image/png;base64,',
      'data:image/png;base64,not base64!',
      'https://example.test/logo.png',
      '',
      null,
      7,
    ])
      expect(isWorkspaceLogoImage(value)).toBe(false)
    const prefix = 'data:image/png;base64,'
    expect(
      isWorkspaceLogoImage(prefix + 'A'.repeat(WORKSPACE_LOGO_IMAGE_MAX_LENGTH - prefix.length))
    ).toBe(true)
    expect(isWorkspaceLogoImage(prefix + 'A'.repeat(WORKSPACE_LOGO_IMAGE_MAX_LENGTH))).toBe(false)
  })
})

describe('sealed message bodies', () => {
  const sealed = {
    workspaceId: 'workspace-1',
    messageId: 'message-1',
    field: 'prompt',
    ckv: 1,
    nonce: 'AAAAAAAAAAAAAAAA',
    ciphertext: 'c2VhbGVk',
  }

  test.each([['prompt'], ['answer'], ['conclusion:dlg_01HZY3V7K2M9QW8E4R6T5Y0P1A']])(
    'accepts a well-formed %s seal',
    (field) => {
      expect(isSealedMessageBody({ ...sealed, field })).toBe(true)
    }
  )

  test.each([
    ['a non-object', 'sealed'],
    ['null', null],
    ['an array', []],
    ['an extra field', { ...sealed, plaintext: 'leak' }],
    ['a missing field', { ...sealed, nonce: undefined }],
    ['a bad workspace id', { ...sealed, workspaceId: 'has space' }],
    ['a bad message id', { ...sealed, messageId: '' }],
    ['an unknown field', { ...sealed, field: 'title' }],
    ['a malformed conclusion', { ...sealed, field: 'conclusion:job_1' }],
    ['a zero key version', { ...sealed, ckv: 0 }],
    ['a fractional key version', { ...sealed, ckv: 1.5 }],
    ['a short nonce', { ...sealed, nonce: 'AAAA' }],
    ['a padded nonce', { ...sealed, nonce: 'AAAAAAAAAAAAAA==' }],
    ['a non-base64url ciphertext', { ...sealed, ciphertext: 'not+url/safe' }],
    ['an oversized ciphertext', { ...sealed, ciphertext: 'A'.repeat(1_400_001) }],
  ])('rejects %s', (_, value) => {
    expect(isSealedMessageBody(value)).toBe(false)
  })
})

test('every configured spend-cap preset round-trips without coercion', () => {
  for (const value of OCTY_SPEND_CAP_PRESETS_USD) expect(isOctySpendCap(value)).toBe(true)
  expect(isOctySpendCap(OCTY_DEFAULT_SPEND_CAP_USD)).toBe(true)
  for (const value of [50, ' 50 ', '050', '0', '101', '1000', null, {}, ['50']])
    expect(isOctySpendCap(value)).toBe(false)
})

test('there is no cap until someone picks one, and a preset is always a real cap', () => {
  expect(OCTY_DEFAULT_SPEND_CAP_USD).toBe('none')
  expect(hasSpendCap(spendCapAmount(OCTY_DEFAULT_SPEND_CAP_USD))).toBe(false)
  for (const preset of OCTY_SPEND_CAP_PRESETS_USD) {
    expect(spendCapAmount(preset)).toBe(Number(preset))
    expect(hasSpendCap(spendCapAmount(preset))).toBe(true)
  }
  expect(spendCapAmount('50') * OCTY_SPEND_ALERT_SHARE).toBe(20)
})
