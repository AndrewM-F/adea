// The lazy icon catalog stores common SVG tokens once. Decode only the icon being rendered.
const codes = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
const tokens = [
  ' fill="',
  ' stop-color="',
  ' offset="',
  ' d="',
  ' color-interpolation-filters="',
  ' height="',
  ' result="',
  ' width="',
  ' transform="',
  ' fill-rule="',
  ' flood-opacity="',
  ' stdDeviation="',
  ' filterUnits="',
  ' id="',
  ' gradientUnits="',
  ' opacity="',
  ' rx="',
  ' gradientTransform="',
  ' filter="',
  ' clip-rule="',
  '<path',
  '<stop',
  '</linearGradient>',
  '<linearGradient',
  '<feGaussianBlur',
  '<rect',
  '<feBlend',
  '</filter>',
  '<feFlood',
  '</g>',
  '<ellipse',
  '<filter',
  '</defs>',
  '<defs>',
  '<radialGradient',
  '</radialGradient>',
  ' stop-opacity="',
  ' x1="',
  ' x2="',
  ' y1="',
  ' y2="',
  ' cx="',
  ' cy="',
  ' x="',
  ' y="',
  ' in2="',
  ' in="',
  ' href="',
  'url(#SVG',
  ' stroke-width="',
  ' fill-opacity="',
  ' clip-path="',
  ' mask="',
  ' ry="',
  '<circle ',
  '</clipPath>',
  '</mask>',
  '<feColorMatrix ',
  '<use ',
  '<g ',
  ' maskUnits="',
  '<clipPath',
] as const

export function encodeSvgBody(body: string): string {
  let encoded = body.replaceAll('~', '~~')
  for (const [index, token] of tokens.entries()) {
    encoded = encoded.replaceAll(token, `~${codes[index]}`)
  }
  return encoded
}

export function decodeSvgBody(body: string): string {
  let start = 0
  let result = ''
  for (let i = body.indexOf('~'); i !== -1; i = body.indexOf('~', start)) {
    const code = body[i + 1]
    if (!code) break
    const token = code === '~' ? '~' : tokens[codes.indexOf(code)]
    result += body.slice(start, i) + (token ?? body.slice(i, i + 2))
    start = i + 2
  }
  return result + body.slice(start)
}
