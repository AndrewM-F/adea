import { describe, expect, test } from 'bun:test'

import { isSimAllowedEmail } from '../src/server/sim-email-allowlist'

const configured = { ADEA_SIM_ALLOWED_EMAILS: ' Person@Example.com , *@partner.test ' }

describe('the Sim email allowlist', () => {
  test('every adea.dev address matches without configuration', () => {
    expect(isSimAllowedEmail('someone@adea.dev', {})).toBe(true)
    expect(isSimAllowedEmail(' Someone@ADEA.dev ', {})).toBe(true)
  })

  test('a lookalike domain does not match', () => {
    for (const email of ['someone@adea.dev.evil.test', 'someone@notadea.dev', 'adea.dev@evil.test'])
      expect(isSimAllowedEmail(email, {})).toBe(false)
  })

  test('configured exact addresses and domains match, case-insensitively', () => {
    expect(isSimAllowedEmail('person@example.com', configured)).toBe(true)
    expect(isSimAllowedEmail('PERSON@example.COM', configured)).toBe(true)
    expect(isSimAllowedEmail('anyone@partner.test', configured)).toBe(true)
    expect(isSimAllowedEmail('other@example.com', configured)).toBe(false)
    expect(isSimAllowedEmail('anyone@sub.partner.test', configured)).toBe(false)
  })

  test('a missing or malformed email never matches', () => {
    for (const email of [null, undefined, '', 'adea.dev', '@adea.dev', 'a b@adea.dev'])
      expect(isSimAllowedEmail(email, configured)).toBe(false)
  })
})
