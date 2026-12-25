import { TextLink } from '@adea-ai/ui/components/ui/text-link'
import { Heading } from '@adea-ai/ui/components/ui/typography'

/**
 * What a signed-in account outside the early-access allowlist sees instead of a gated page.
 * Octy's pages name Octy; desktop sign-in names Adea.
 */
export function EarlyAccessNotice(props: { product?: 'ADEA' | 'Octy' }) {
  const product = () => props.product ?? 'ADEA'
  return (
    <main class="auth-shell">
      <section class="auth-panel" aria-labelledby="early-access-title">
        <p class="auth-eyebrow">{product()}</p>
        <Heading as="h1" size="display" data-auth-title id="early-access-title">
          {product()} is in early access
        </Heading>
        <p class="auth-introduction" role="status">
          Please open an issue on GitLab if you&apos;d like to contribute.
        </p>
        <div class="auth-actions">
          <TextLink
            href="https://gitlab.com/adea-ai/ade/adea/-/issues"
            target="_blank"
            rel="noreferrer"
          >
            ADEA on GitLab
          </TextLink>
          <TextLink href="/auth/sign-in">Sign in with another account</TextLink>
        </div>
      </section>
    </main>
  )
}
