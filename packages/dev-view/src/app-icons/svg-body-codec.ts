// The lazy icon catalog stores common SVG tokens once. Decode only the icon being rendered.
const codes = '0123456789abcdefghijklmnopqrstuvwxyz'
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
] as const

export function encodeSvgBody(body: string): string {
  let encoded = body.replaceAll('~', '~~')
  for (const [index, token] of tokens.entries()) {
    encoded = encoded.replaceAll(token, `~${codes[index]}`)
  }
  return encoded
}

export function decodeSvgBody(body: string): string {
  return body.replaceAll(/~([~0-9a-z])/g, (match, code: string) =>
    code === '~' ? '~' : (tokens[codes.indexOf(code)] ?? match)
  )
}
