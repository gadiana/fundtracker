/**
 * Stops the page behind a dialog or the phone menu from scrolling. Every open one holds a lock,
 * and the page scrolls again once the last is released, whatever order they close in.
 */
const holders = new Set<symbol>();

function apply() {
  document.body.style.overflow = holders.size ? 'hidden' : '';
}

export function lockScroll() {
  const token = Symbol('scroll-lock');
  holders.add(token);
  apply();
  return () => {
    if (!holders.delete(token)) return;
    apply();
  };
}

/**
 * Safety net, run on every page change: if no dialog or menu is actually on screen, the page must
 * scroll. A lock can be left behind when a component disappears in an unusual way (an error, a
 * hot reload in development), and then the page would stay frozen until a full reload.
 */
export function releaseStaleScrollLocks() {
  // a closed phone menu stays in the page, inert: it doesn't count
  const open = [...document.querySelectorAll('[aria-modal="true"]')].some((el) => !el.closest('[inert]'));
  if (open) return;
  holders.clear();
  apply();
}

// a hot reload in development replaces this module: don't leave the page frozen behind
if (import.meta.hot) import.meta.hot.dispose(() => (document.body.style.overflow = ''));
