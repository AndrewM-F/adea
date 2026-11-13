import { Heading } from '@adea-ai/ui/components/ui/typography'

/**
 * What a signed-in account outside the early-access allowlist sees instead of a gated page.
 * Octy's pages name Octy; desktop sign-in names Adea.
 */
export function EarlyAccessNotice(props: { product?: 'Adea' | 'Octy' }) {
  const product = () => props.product ?? 'Adea'
  return (
    <main class="auth-shell">
      <section class="auth-panel" aria-labelledby="early-access-title">
        <p class="auth-eyebrow">{product()}</p>
        <Heading as="h1" size="display" data-auth-title id="early-access-title">
          {product()} is in early access
        </Heading>
        <p class="auth-introduction" role="status">
          Please reach out on github if you&apos;d like to contribute.
        </p>
        <a href="https://github.com/adea-ai/adea" target="_blank" rel="noreferrer">
          Adea on GitHub
        </a>
      </section>
    </main>
  )
}
