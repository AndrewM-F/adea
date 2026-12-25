const open = () => {
  if (window.location.hash) window.location.reload()
}

/**
 * Opens another link to the page already open here: an invitation or a guest link differs from the
 * last one only in its fragment, so the browser loads nothing and the page would keep the old one.
 * Answers with how to stop.
 */
export function openNewLinks(): () => void {
  window.addEventListener('hashchange', open)
  return () => window.removeEventListener('hashchange', open)
}
