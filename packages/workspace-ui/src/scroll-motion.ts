/**
 * How a jump the app makes itself should scroll: smoothly, or at once for someone who asked for
 * less motion. The sheet's `scroll-behavior: auto` does not reach a smooth behavior passed to
 * scrollTo or scrollIntoView, so every such call takes this instead.
 */
export function scrollMotion(): ScrollBehavior {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'auto'
    : 'smooth'
}
