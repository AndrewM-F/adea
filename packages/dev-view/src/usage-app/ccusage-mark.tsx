/*
 * The ccusage logo, unchanged from github.com/ccusage/ccusage (docs/public/logo.svg, MIT licence,
 * copyright ryoppippi), served as a static asset (apps/web/public/third-party/ccusage-logo.svg) so
 * its own colours stay intact. Used only to credit ccusage, never as Adea's own mark.
 */
const CCUSAGE_LOGO_URL = '/third-party/ccusage-logo.svg'

export function CcusageMark(props: { size: 20 | 28; decorative?: boolean }) {
  return (
    <img
      class={props.size === 20 ? 'dev-usage__mark dev-usage__mark--sm' : 'dev-usage__mark'}
      src={CCUSAGE_LOGO_URL}
      width={props.size}
      height={props.size}
      alt={props.decorative ? '' : 'ccusage logo'}
    />
  )
}
