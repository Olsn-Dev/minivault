// Scroll bars only while scrolling (wish 11).
//
// macOS: the system's own overlay scroll bars do this already (and follow "Show scroll bars" in
// System Settings), so nothing is styled there. Windows (WebView2) shows classic bars all the
// time: there the bar is transparent until the area is scrolled or the pointer is on its edge.

const HIDE_AFTER = 900;

export function setUpScrollbars() {
  const root = document.documentElement;
  const windows = /Windows/i.test(navigator.userAgent);
  root.dataset.os = windows ? 'windows' : /Mac/i.test(navigator.userAgent) ? 'mac' : 'other';
  if (!windows) return;
  const timers = new WeakMap<Element, number>();
  const show = (el: Element) => {
    el.classList.add('is-scrolling');
    window.clearTimeout(timers.get(el));
    timers.set(el, window.setTimeout(() => el.classList.remove('is-scrolling'), HIDE_AFTER));
  };
  document.addEventListener('scroll', (e) => {
    const el = e.target === document ? document.scrollingElement : (e.target as Element | null);
    if (el) show(el);
  }, { capture: true, passive: true });
  // Near the right or bottom edge of a scrolling area: show its bar so it can be grabbed.
  document.addEventListener('pointermove', (e) => {
    const el = e.target as Element | null;
    for (let n: Element | null = el; n && n !== root; n = n.parentElement) {
      if (n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1) {
        const r = n.getBoundingClientRect();
        if (r.right - e.clientX < 16 || r.bottom - e.clientY < 16) show(n);
        break;
      }
    }
  }, { passive: true });
}
