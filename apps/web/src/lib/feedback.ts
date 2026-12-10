// The Send Feedback action opens the new-issue form of ADEA's GitLab project in
// a new window. The description follows the project's Feedback template
// (.gitlab/issue_templates/Feedback.md) with the app/version/platform context
// filled in. Nothing is submitted automatically: the user reviews the draft
// issue before filing it.
export const ADEA_SOURCE_URL = 'https://gitlab.com/adea-ai/ade/adea'
const ADEA_ISSUES_URL = `${ADEA_SOURCE_URL}/-/issues/new`

export function adeaFeedbackUrl(version: string | undefined, platform: 'desktop' | 'web') {
  const description = [
    '## Context',
    '',
    'App: ADEA',
    `Version: ${version || 'unavailable'}`,
    `Platform: ${platform}`,
    '',
    '## Feedback',
    '',
    '',
  ].join('\n')
  const params = new URLSearchParams({ 'issue[description]': description })
  return `${ADEA_ISSUES_URL}?${params.toString()}`
}
