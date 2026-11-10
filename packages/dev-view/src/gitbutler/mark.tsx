/*
 * GitButler's official icon, unchanged from GitButler's docs assets
 * (https://gitbutler-docs-images-public.s3.us-east-1.amazonaws.com/md-logo.png, © GitButler),
 * served as a static asset (apps/web/public/third-party/gitbutler-logo.png). Used only to credit
 * GitButler, never as Adea's own mark.
 */
export const GITBUTLER_LOGO_URL = '/third-party/gitbutler-logo.png'

export function GitButlerMark(props: { size: number; decorative?: boolean; class?: string }) {
  return (
    <img
      class={props.class}
      src={GITBUTLER_LOGO_URL}
      width={props.size}
      height={props.size}
      alt={props.decorative ? '' : 'GitButler logo'}
    />
  )
}
