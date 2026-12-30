// Where the small view of the agent's browser sits, and when (FloatingBrowser.jsx). Pure.

export const CORNERS = ['bottom-end', 'bottom-start', 'top-end', 'top-start'];

/** The corner nearest to where it was dropped. `x`, `y` = its centre in the chat area, `rtl` = the start is on the right. */
export function cornerAt({ x, y, width, height, rtl }) {
  const right = x > width / 2;
  return `${y > height / 2 ? 'bottom' : 'top'}-${right === !rtl ? 'end' : 'start'}`;
}

/**
 * Shown while the session's browser is open, unless the owner closed it or sees the same picture elsewhere: in another
 * part of the cockpit, or as a real window on their screen.
 */
export function floats({ on, browser, closed, elsewhere }) {
  return !!(on && browser?.open && !browser.windowed && !closed && !elsewhere);
}

/** 'https://www.example.com/a?b' → 'example.com'. */
export function siteOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.host.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}
