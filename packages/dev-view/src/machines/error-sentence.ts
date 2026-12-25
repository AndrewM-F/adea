/** A host's error text as a toast shows it: the runtime writes a lowercase clause with no full stop. */
export function errorSentence(message: string): string {
  const text = message.trim()
  if (!text) return ''
  const sentence = text.charAt(0).toUpperCase() + text.slice(1)
  return /[.!?…]$/.test(sentence) ? sentence : `${sentence}.`
}
