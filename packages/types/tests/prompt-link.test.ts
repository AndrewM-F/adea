// Prompt links (adea#398): a link round-trips, a hostile one is refused, and a reference resolves
// only to a project bound to exactly that repository.
import { describe, expect, test } from 'bun:test'

import {
  decodePromptLinkHash,
  decodePromptLinkPayload,
  encodePromptLink,
  matchPromptLinkProjects,
  parsePromptLinkRef,
  PROMPT_LINK_HASH_PREFIX,
  PROMPT_LINK_MAX_PROMPT,
  promptHasHiddenCharacters,
  promptLinkHashFromDesktopUrl,
  promptLinkRefLabel,
  promptLinkWebUrl,
} from '../src/prompt-link'

const payloadOf = (wire: unknown) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(wire))))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

/** A flag written with tag characters. */
const flag = (tags: string) =>
  String.fromCodePoint(0x1f3f4, ...[...tags].map((tag) => 0xe0000 + tag.charCodeAt(0)), 0xe007f)

describe('references', () => {
  test('reads a GitLab merge request in a nested namespace', () => {
    const ref = parsePromptLinkRef(
      'https://gitlab.com/adea-ai/ade/adea/-/merge_requests/412?diff_id=3#note_1'
    )
    expect(ref).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      repository: 'adea-ai/ade/adea',
      kind: 'merge_request',
      number: 412,
      url: 'https://gitlab.com/adea-ai/ade/adea/-/merge_requests/412',
    })
    expect(promptLinkRefLabel(ref!)).toBe('adea-ai/ade/adea!412')
  })

  test('reads GitLab issues, work items and bare repositories', () => {
    expect(parsePromptLinkRef('https://gitlab.com/a/b/c/-/work_items/9')?.kind).toBe('issue')
    expect(parsePromptLinkRef('https://gitlab.com/a/b/-/issues/9')?.url).toBe(
      'https://gitlab.com/a/b/-/issues/9'
    )
    expect(parsePromptLinkRef('https://GitLab.com/a/b/')?.url).toBe('https://gitlab.com/a/b')
  })

  test('reads GitHub pull requests and issues', () => {
    const ref = parsePromptLinkRef('https://github.com/owner/repo/pull/7/files')
    expect(ref).toBeUndefined()
    expect(parsePromptLinkRef('https://github.com/owner/repo/pull/7')).toMatchObject({
      kind: 'pull_request',
      number: 7,
    })
    expect(promptLinkRefLabel(parsePromptLinkRef('https://github.com/o/r/issues/3')!)).toBe('o/r#3')
  })

  test('refuses other schemes, hosts, credentials, ports and traversal', () => {
    for (const url of [
      'http://gitlab.com/a/b',
      'https://gitlab.example.com/a/b',
      'https://evil.com/gitlab.com/a/b',
      'https://user:pw@github.com/a/b',
      'https://github.com:8443/a/b',
      'https://github.com/a',
      'https://github.com/a/../b',
      'https://gitlab.com/a/b/-/merge_requests/0',
      'https://gitlab.com/a/b/-/pipelines/1',
      'javascript:alert(1)',
      'not a url',
    ])
      expect(parsePromptLinkRef(url)).toBeUndefined()
  })
})

describe('round trip', () => {
  test('a prompt with a reference and preferences survives encode and decode', () => {
    const ref = parsePromptLinkRef('https://gitlab.com/adea-ai/ade/adea/-/merge_requests/1')!
    const built = encodePromptLink({
      prompt: 'Review this MR\r\nand list risks.  ',
      ref,
      harness: 'claude-code',
      model: 'opus',
    })
    expect(built.ok).toBe(true)
    const url = promptLinkWebUrl('https://adea.dev/', built.payload!)
    expect(url.startsWith(`https://adea.dev/${PROMPT_LINK_HASH_PREFIX}`)).toBe(true)
    const opened = decodePromptLinkHash(new URL(url).hash)
    expect(opened).toEqual({
      ok: true,
      link: {
        prompt: 'Review this MR\nand list risks.',
        ref,
        harness: 'claude-code',
        model: 'opus',
      },
    })
  })

  test('keeps unicode text intact', () => {
    const built = encodePromptLink({ prompt: 'Überprüfe 漢字 ✓' })
    expect(decodePromptLinkPayload(built.payload!)).toEqual({
      ok: true,
      link: { prompt: 'Überprüfe 漢字 ✓' },
    })
  })

  test('a hash that is not a prompt link is left alone', () => {
    expect(decodePromptLinkHash('#settings/account')).toBeNull()
    expect(decodePromptLinkHash('')).toBeNull()
  })
})

describe('refusals', () => {
  test('a newer version is unsupported, not guessed at', () => {
    expect(decodePromptLinkHash('#prompt/v2/abc')).toEqual({
      ok: false,
      reason: 'unsupported_version',
    })
  })

  test('malformed payloads', () => {
    expect(decodePromptLinkPayload('***').ok).toBe(false)
    expect(decodePromptLinkPayload(payloadOf([1, 2]))).toEqual({ ok: false, reason: 'malformed' })
    expect(decodePromptLinkPayload(payloadOf({ p: 'x', auto: true }))).toEqual({
      ok: false,
      reason: 'malformed',
    })
    expect(decodePromptLinkPayload(payloadOf({ p: 7 }))).toEqual({ ok: false, reason: 'malformed' })
    expect(decodePromptLinkPayload(payloadOf({ p: '   ' }))).toEqual({
      ok: false,
      reason: 'malformed',
    })
    expect(decodePromptLinkPayload(payloadOf({ p: 'x', h: 'rm -rf /' }))).toEqual({
      ok: false,
      reason: 'malformed',
    })
  })

  test('hidden and reordering characters', () => {
    for (const hidden of ['‮', '​', '\u0007', '﻿', '⁦'])
      expect(decodePromptLinkPayload(payloadOf({ p: `fix${hidden}this` }))).toEqual({
        ok: false,
        reason: 'hidden_characters',
      })
    for (const code of [
      0xad, 0x2065, 0x3164, 0xfe00, 0xfe0e, 0xfe0f, 0xfff9, 0x13430, 0x1bca0, 0x1d173, 0xe0041,
      0xe0100,
    ])
      expect(
        decodePromptLinkPayload(payloadOf({ p: `fix${String.fromCodePoint(code)}this` }))
      ).toEqual({ ok: false, reason: 'hidden_characters' })
    expect(decodePromptLinkPayload(payloadOf({ p: 'tabs\tand\nnewlines' })).ok).toBe(true)
  })

  test('the hidden characters of an emoji, only where an emoji takes them', () => {
    for (const shown of [
      '\u2764\ufe0f',
      '\u2764\ufe0e',
      '1\ufe0f\u20e3',
      flag('gbeng'),
      flag('gbsct'),
      flag('gbwls'),
    ])
      expect(decodePromptLinkPayload(payloadOf({ p: `ship it ${shown} now` })).ok).toBe(true)
    for (const hidden of [
      '\u2764\ufe0f\ufe0f',
      '\u2764\ufe0f\ufe0e',
      '1\ufe0f',
      flag('gbxyz'),
      `${flag('gbeng')}\ufe0f`,
    ])
      expect(decodePromptLinkPayload(payloadOf({ p: `ship it ${hidden} now` }))).toEqual({
        ok: false,
        reason: 'hidden_characters',
      })
  })

  test('joiners where a script or an emoji is written with them', () => {
    for (const shown of [
      '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', // Persian
      '\u06f5\u200c\u0634\u0646\u0628\u0647',
      'PDF\u200c\u0647\u0627',
      '\u0647\u200d.',
      '\u0915\u094d\u200d\u0937 \u0915\u094d\u200c\u0937', // Hindi
      '\u09b0\u200d\u09cd\u09af', // Bengali
      '\u0b95\u0bcd\u200c\u0bb7', // Tamil
      '\u0dc1\u0dca\u200d\u0dbb\u0dd3', // Sinhala
      '\u{1f469}\u200d\u{1f4bb}',
      '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}',
      '\u{1f469}\u{1f3fd}\u200d\u{1f9b0}',
      '\u{1f3f3}\ufe0f\u200d\u{1f308}',
      '\u{1f575}\ufe0f\u200d\u2642\ufe0f',
      '\u{1f9d1}\u{1f3fb}\u200d\u2764\ufe0f\u200d\u{1f48b}\u200d\u{1f9d1}\u{1f3fc}',
    ])
      expect(decodePromptLinkPayload(payloadOf({ p: `see ${shown} now` })).ok).toBe(true)
  })

  test('joiners anywhere else', () => {
    for (const hidden of [
      'th\u200cis',
      'th\u200dis',
      'e\u0308\u200cx',
      '\u0438\u200d\u0438',
      '1\u200d2',
      '\u200c\u0645',
      'PDF\u200d\u0647\u0627',
      '\u0645\u200c\u200c\u0645',
      '\u0645\u200c\u200d\u0645',
      '\u0915\u094d\u200d\u200d\u0937',
      '\u0645\u200b\u0645',
      '\u0645\u034f\u200c\u0645',
      '\u0645\ufe0f\u200c\u0645',
      '\u0645\u202e\u0645',
      '\u{1f469}\u200d',
      '\u{1f469}\u200d now',
      '\u{1f469}\u200d\u200d\u{1f4bb}',
      '\u{1f469}\u200c\u{1f4bb}',
      '\u{1f469}\u200dx',
      'x\u200d\u{1f4bb}',
      '\u{1f469}\ufe0f\ufe0f\u200d\u{1f4bb}',
    ])
      expect(decodePromptLinkPayload(payloadOf({ p: `see ${hidden} now` }))).toEqual({
        ok: false,
        reason: 'hidden_characters',
      })
  })

  test('a long text is read in one pass', () => {
    for (const unit of [
      '\u064b',
      '\u0645',
      '\u0645\u200c',
      '\u200c\u064b',
      '\u{1f469}\u200d',
      '\u{1f469}\ufe0f',
      'a',
    ]) {
      const text = `\u0645${unit.repeat(200_000)}`
      const start = performance.now()
      promptHasHiddenCharacters(text)
      // Milliseconds in one pass; a pass per character would take minutes.
      expect(performance.now() - start).toBeLessThan(2_000)
    }
  })

  test('size bounds', () => {
    expect(encodePromptLink({ prompt: 'x'.repeat(PROMPT_LINK_MAX_PROMPT + 1) })).toEqual({
      ok: false,
      reason: 'too_large',
    })
    expect(decodePromptLinkPayload('A'.repeat(9000))).toEqual({ ok: false, reason: 'too_large' })
  })

  test('an unrecognized reference fails the whole link', () => {
    expect(decodePromptLinkPayload(payloadOf({ p: 'x', r: 'https://evil.com/a/b' }))).toEqual({
      ok: false,
      reason: 'unrecognized_reference',
    })
  })

  test('a link is never built around something shaped like a token', () => {
    const fake = ['glpat', 'A'.repeat(20)].join('-')
    expect(encodePromptLink({ prompt: `use ${fake}` })).toEqual({
      ok: false,
      reason: 'credential',
    })
  })
})

describe('desktop URLs', () => {
  const payload = encodePromptLink({ prompt: 'hello' }).payload!
  test('a prompt URL becomes the same fragment the web reads', () => {
    expect(promptLinkHashFromDesktopUrl(`adea://prompt/v1/${payload}`, ['adea'])).toBe(
      `${PROMPT_LINK_HASH_PREFIX}${payload}`
    )
  })
  test('another scheme, host, query or fragment is refused', () => {
    for (const url of [
      `adea-dev://prompt/v1/${payload}`,
      `adea://auth/callback?code=x`,
      `adea://prompt/v1/${payload}?x=1`,
      `adea://prompt/v1/${payload}#x`,
      `adea://user@prompt/v1/${payload}`,
      `adea://prompt/v2/${payload}`,
      'adea://prompt/v1/!!!',
    ])
      expect(promptLinkHashFromDesktopUrl(url, ['adea'])).toBeUndefined()
  })
})

describe('project resolution', () => {
  const ref = parsePromptLinkRef('https://gitlab.com/adea-ai/ade/adea/-/merge_requests/1')!
  test('matches only the same host and full nested path', () => {
    const matches = matchPromptLinkProjects(ref, [
      {
        projectId: 'a',
        name: 'adea',
        provider: 'gitlab',
        host: 'gitlab.com:22',
        ownerPath: 'adea-ai/ade/adea.git',
      },
      {
        projectId: 'b',
        name: 'fork',
        provider: 'gitlab',
        host: 'gitlab.com',
        ownerPath: 'me/adea',
      },
      {
        projectId: 'c',
        name: 'mirror',
        provider: 'github',
        host: 'github.com',
        ownerPath: 'adea-ai/ade/adea',
      },
      {
        projectId: 'd',
        name: 'parent',
        provider: 'gitlab',
        host: 'gitlab.com',
        ownerPath: 'adea-ai/ade',
      },
      {
        projectId: 'a',
        name: 'adea',
        provider: 'gitlab',
        host: 'GitLab.com',
        ownerPath: 'Adea-AI/ade/adea',
      },
    ])
    expect(matches.map((match) => match.projectId)).toEqual(['a'])
  })
})
