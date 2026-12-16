import { type Route, type TestInfo } from '@playwright/test'
import { expect, test, type Page } from './support/fixtures'

type ResendResponder = (route: Route) => Promise<void>

type AuthMocks = Readonly<{
  resendBodies: Record<string, unknown>[]
  unexpectedRoutes: string[]
}>

/**
 * Every same-origin Better Auth request is answered by this test. The
 * sign-up response is synthetic, and resend responses never reach the auth
 * service or an email transport.
 */
async function mockAuthRequests(page: Page, resend: ResendResponder): Promise<AuthMocks> {
  const resendBodies: Record<string, unknown>[] = []
  const unexpectedRoutes: string[] = []

  await page.route('**/api/auth/**', async (route) => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname

    if (pathname.endsWith('/sign-up/email')) {
      return route.fulfill({
        status: 200,
        json: {
          token: null,
          user: {
            id: 'synthetic-verification-user',
            name: 'Adea QA',
            email: 'QA.Resend@Example.Test',
            emailVerified: false,
            image: null,
            createdAt: '2026-10-26T00:00:00.000Z',
            updatedAt: '2026-10-26T00:00:00.000Z',
          },
        },
      })
    }

    if (pathname.endsWith('/sign-in/email')) {
      return route.fulfill({
        status: 403,
        json: { code: 'EMAIL_NOT_VERIFIED', message: 'Synthetic verification required' },
      })
    }

    if (pathname.endsWith('/get-session')) {
      return route.fulfill({ status: 200, json: null })
    }

    if (pathname.endsWith('/send-verification-email')) {
      const body = JSON.parse(request.postData() ?? '{}') as Record<string, unknown>
      resendBodies.push(body)
      await resend(route)
      return
    }

    unexpectedRoutes.push(`${request.method()} ${pathname}`)
    return route.fulfill({
      status: 404,
      json: { code: 'synthetic_unexpected_auth_route', message: 'Synthetic auth route miss' },
    })
  })

  return { resendBodies, unexpectedRoutes }
}

function safePageError(error: Error): string {
  const message = error.message
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[redacted email]')
    .replaceAll('synthetic-password-123', '[redacted password]')
  return `${error.name}: ${message}`.slice(0, 500)
}

async function safeAuthFormStructure(page: Page) {
  return page.evaluate(() => ({
    labels: [...document.querySelectorAll('label')].map((label) => ({
      text: label.textContent?.trim() ?? '',
      for: label.htmlFor,
    })),
    inputs: [...document.querySelectorAll('input')].map((input) => ({
      type: input.type,
      name: input.name,
      id: input.id,
      disabled: input.disabled,
      labels: [...(input.labels ?? [])].map((label) => label.textContent?.trim() ?? ''),
    })),
    toggleGroups: [...document.querySelectorAll('[data-slot="toggle-group"]')].map((group) => ({
      label: group.getAttribute('aria-label'),
      items: [...group.querySelectorAll('button,[role="radio"],[role="button"]')].map((item) => ({
        text: item.textContent?.trim() ?? '',
        role: item.getAttribute('role'),
        checked: item.getAttribute('aria-checked'),
        pressed: item.getAttribute('aria-pressed'),
        disabled:
          item instanceof HTMLButtonElement
            ? item.disabled
            : item.getAttribute('aria-disabled') === 'true',
      })),
    })),
  }))
}

async function selectSignUpMode(page: Page, pageErrors: string[]): Promise<void> {
  const displayName = page.getByLabel('Display name')
  try {
    await page.getByRole('button', { name: 'Create account', exact: true }).click({
      timeout: 15_000,
    })
    await expect(displayName).toBeVisible()
  } catch (error) {
    const structure = await safeAuthFormStructure(page)
    throw new Error(
      `Selecting Create account did not reach its accessible field. ` +
        `Page errors: ${JSON.stringify(pageErrors)}. ` +
        `Safe auth form structure: ${JSON.stringify(structure)}`,
      { cause: error }
    )
  }
}

async function openUnverifiedSignUp(
  page: Page,
  viewport: { width: number; height: number }
): Promise<void> {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => {
    if (pageErrors.length < 10) pageErrors.push(safePageError(error))
  })
  await page.setViewportSize(viewport)
  await page.goto('/auth/sign-in')
  await selectSignUpMode(page, pageErrors)
  await page.getByLabel('Display name').fill('Adea QA')
  await page.getByLabel('Email').fill('QA.Resend@Example.Test')
  await page.getByLabel('Password').fill('synthetic-password-123')
  await page.getByRole('button', { name: 'Create account and continue' }).click()
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeFocused()
  await expect(page.getByLabel('Password')).toHaveCount(0)
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const widths = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
  }))
  expect(widths.document).toBeLessThanOrEqual(widths.viewport + 1)
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await testInfo.attach(name, {
    body: await page.screenshot({ fullPage: true }),
    contentType: 'image/png',
  })
}

test('resend shows a pending state, ignores a rapid duplicate, and maps the actual HTTP 429 response', async ({
  page,
  consoleGuard,
}, testInfo) => {
  consoleGuard.expect({
    why: 'the auth service is set to rate-limit the resend',
    status: 429,
    url: /\/api\/auth\/send-verification-email$/,
  })
  let releaseResponse!: () => void
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve
  })
  let markResendStarted!: () => void
  const resendStarted = new Promise<void>((resolve) => {
    markResendStarted = resolve
  })
  const mocks = await mockAuthRequests(page, async (route) => {
    markResendStarted()
    await responseGate
    await route.fulfill({
      status: 429,
      json: { message: 'Synthetic rate limit detail without an error code' },
    })
  })

  await openUnverifiedSignUp(page, { width: 1440, height: 900 })
  await expectNoHorizontalOverflow(page)
  const resendButton = page.getByRole('button', { name: 'Send again' })
  const editEmailButton = page.getByRole('button', { name: 'Edit email' })
  const returnToSignInButton = page.getByRole('button', { name: 'Return to sign in' })
  const resendBounds = await resendButton.boundingBox()
  const editBounds = await editEmailButton.boundingBox()
  const returnBounds = await returnToSignInButton.boundingBox()
  expect(resendBounds).not.toBeNull()
  expect(editBounds).not.toBeNull()
  expect(returnBounds).not.toBeNull()
  // All three actions share one row on a desktop-width panel.
  expect(editBounds!.x).toBeGreaterThan(resendBounds!.x)
  expect(returnBounds!.x).toBeGreaterThan(editBounds!.x)
  expect(Math.abs(editBounds!.y - resendBounds!.y)).toBeLessThanOrEqual(1)
  expect(Math.abs(returnBounds!.y - resendBounds!.y)).toBeLessThanOrEqual(1)
  await attachScreenshot(page, testInfo, 'verification-check-email-desktop')

  try {
    await page.mouse.dblclick(
      resendBounds!.x + resendBounds!.width / 2,
      resendBounds!.y + resendBounds!.height / 2
    )
    await resendStarted

    const sendAgain = page.getByRole('button', { name: 'Send again', exact: true })
    await expect(sendAgain).toBeDisabled()
    await expect(sendAgain.locator('[data-slot="spinner"]')).toBeVisible()
    await expect(
      page.getByRole('status', { name: 'Requesting a verification link', exact: true })
    ).toBeVisible()
    expect(mocks.resendBodies).toHaveLength(1)
    expect(mocks.resendBodies[0]).toEqual({
      email: 'QA.Resend@Example.Test',
      callbackURL: '/today',
    })
  } finally {
    releaseResponse()
  }

  // The resend's outcome is a toast, so the check-email view keeps its layout.
  await expect(
    page
      .getByRole('region', { name: /^Notifications/ })
      .getByText('Too many attempts. Wait a moment, then try again.', { exact: true })
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send again' })).toBeEnabled()
  expect(mocks.unexpectedRoutes).toEqual([])
  expect(mocks.resendBodies).toHaveLength(1)
  await attachScreenshot(page, testInfo, 'verification-resend-desktop-rate-limit')
})

test('generic resend errors do not reveal account state; edit and return reset the form on mobile', async ({
  page,
  consoleGuard,
}, testInfo) => {
  consoleGuard.expect({
    why: 'the auth service is set to refuse the resend',
    status: 400,
    url: /\/api\/auth\/send-verification-email$/,
  })
  const mocks = await mockAuthRequests(page, async (route) => {
    await route.fulfill({
      status: 400,
      json: { code: 'USER_NOT_FOUND', message: 'Synthetic private provider detail' },
    })
  })

  await openUnverifiedSignUp(page, { width: 390, height: 844 })
  await expectNoHorizontalOverflow(page)

  const resend = page.getByRole('button', { name: 'Send again' })
  const editEmail = page.getByRole('button', { name: 'Edit email' })
  const returnToSignIn = page.getByRole('button', { name: 'Return to sign in' })
  const resendBounds = await resend.boundingBox()
  const editBounds = await editEmail.boundingBox()
  const returnBounds = await returnToSignIn.boundingBox()
  expect(resendBounds).not.toBeNull()
  expect(editBounds).not.toBeNull()
  expect(returnBounds).not.toBeNull()
  // On a phone the two main actions share a row; the third may wrap below them.
  expect(editBounds!.x).toBeGreaterThan(resendBounds!.x)
  expect(Math.abs(editBounds!.y - resendBounds!.y)).toBeLessThanOrEqual(1)
  expect(returnBounds!.y).toBeGreaterThanOrEqual(editBounds!.y)
  await attachScreenshot(page, testInfo, 'verification-check-email-mobile')

  await resend.click()
  const genericStatus = 'Check your inbox for a verification link.'
  // The page's introduction already says it; the resend's toast repeating it word for word is the
  // generic answer, so both read the same once the refused resend lands.
  const notifications = page.getByRole('region', { name: /^Notifications/ })
  await expect(notifications.getByText(genericStatus, { exact: true })).toBeVisible()
  await expect(page.getByRole('status').filter({ hasText: genericStatus })).toHaveCount(1)
  await expect(page.getByText('Synthetic private provider detail')).toHaveCount(0)
  expect(mocks.resendBodies).toEqual([{ email: 'QA.Resend@Example.Test', callbackURL: '/today' }])
  await expectNoHorizontalOverflow(page)
  await attachScreenshot(page, testInfo, 'verification-resend-mobile-generic')

  await editEmail.click()
  await expect(page.getByLabel('Email')).toBeFocused()
  await expect(page.getByLabel('Email')).toHaveValue('QA.Resend@Example.Test')
  await expect(page.getByLabel('Display name')).toHaveValue('Adea QA')
  await expect(page.getByLabel('Password')).toHaveValue('')
  await expect(notifications.getByText(genericStatus, { exact: true })).toHaveCount(0)
  await expectNoHorizontalOverflow(page)

  await page.getByLabel('Password').fill('synthetic-password-123')
  await page.getByRole('button', { name: 'Create account and continue' }).click()
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeFocused()
  await page.getByRole('button', { name: 'Return to sign in' }).click()
  await expect(page.getByRole('button', { name: 'Sign in and continue' })).toBeVisible()
  await expect(page.getByLabel('Email')).toBeFocused()
  await expect(page.getByLabel('Password')).toHaveValue('')
  await expect(page.getByLabel('Display name')).toHaveCount(0)
  await expectNoHorizontalOverflow(page)
  expect(mocks.unexpectedRoutes).toEqual([])
})
