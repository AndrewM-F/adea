import { describe, expect, test } from 'bun:test'
import { adeaFeedbackUrl } from '../src/lib/feedback'

describe('adeaFeedbackUrl', () => {
  test('builds the prefilled GitLab issue form for the desktop lane', () => {
    const url = new URL(adeaFeedbackUrl('0.74.8', 'desktop'))
    expect(`${url.origin}${url.pathname}`).toBe('https://gitlab.com/adea-ai/ade/adea/-/issues/new')
    const description = url.searchParams.get('issue[description]') ?? ''
    expect(description).toContain('App: ADEA')
    expect(description).toContain('Version: 0.74.8')
    expect(description).toContain('Platform: desktop')
    expect(description).toContain('## Feedback')
  })

  test('covers the web lane and falls back when the version is unknown', () => {
    const url = new URL(adeaFeedbackUrl(undefined, 'web'))
    const description = url.searchParams.get('issue[description]') ?? ''
    expect(description).toContain('Version: unavailable')
    expect(description).toContain('Platform: web')
  })
})
