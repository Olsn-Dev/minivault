// Small shared UI pieces.
import { cloneElement, useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react';
import { LANGUAGES, isLang } from '../i18n/index.ts';
import { useI18n } from './i18n.tsx';
import { GuideButton, ThemePicker } from './Prefs.tsx';
import { Icon, type IconName } from './icons.tsx';

/**
 * Shows the element while `show` is true and lets it leave softly: when `show` turns false the
 * last rendered element stays for `ms` with the class "leaving" (its CSS fades it out), then goes.
 * The element is a function so it is only built while its data exists. A timer, not
 * `animationend`, removes it, so it also goes when the animation never runs (a window in the
 * background, reduced motion).
 */
export function Appear({ show, ms = 140, children }: { show: boolean; ms?: number; children: () => ReactElement<{ className?: string }> }) {
  const last = useRef<ReactElement<{ className?: string }> | null>(null);
  const [, gone] = useState(0);
  if (show) last.current = children();
  useEffect(() => {
    if (show || !last.current) return;
    const id = setTimeout(() => { last.current = null; gone((n) => n + 1); }, ms);
    return () => clearTimeout(id);
  }, [show, ms]);
  const el = last.current;
  if (!el) return null;
  return show ? el : cloneElement(el, { className: `${el.props.className ?? ''} leaving`, 'aria-hidden': true } as { className: string });
}

/**
 * An empty list that says what belongs there and, when there is an obvious next step, offers it.
 * 'ok' is for good news (nothing to fix), with a green tick. No motion: empty is calm.
 */
export function EmptyState({ icon, text, action, tone }: { icon: IconName; text: ReactNode; action?: ReactNode; tone?: 'ok' }) {
  return (
    <div className={`empty-state${tone ? ` ${tone}` : ''}`}>
      <span className="empty-icon"><Icon name={tone === 'ok' ? 'check' : icon} size={22} /></span>
      <p>{text}</p>
      {action}
    </div>
  );
}

export function Modal(props: { title: string; children: ReactNode; footer: ReactNode; onClose?: () => void; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose?.();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);
  const box = useRef<HTMLDivElement>(null);
  const onKeyDown = useDialogFocus(box);
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={props.title}>
      <div className="modal" ref={box} tabIndex={-1} onKeyDown={onKeyDown} style={props.wide ? { maxWidth: 680 } : undefined}>
        <header>{props.title}</header>
        <div className="body">{props.children}</div>
        <footer>{props.footer}</footer>
      </div>
    </div>
  );
}

export function Busy({ text }: { text: string }) {
  return (
    <div className="busy-overlay">
      <div className="busy-box">
        <span className="spinner" /> {text}
      </div>
    </div>
  );
}

// Widths of the placeholder lines, so the rows don't all look the same. Fixed, not random, so a
// re-render doesn't make them jump.
const SK_WIDTHS = ['46%', '34%', '58%', '40%', '52%', '30%', '44%', '62%'];

/**
 * Placeholder rows shown while a list loads, shaped like the rows that will replace them:
 * 'table' like a file row (checkbox, thumbnail, name, status), 'list' like a history or comment
 * entry (avatar, two lines). Screen readers hear "Loading…" once.
 */
export function Skeleton({ kind = 'table', rows = 6 }: { kind?: 'table' | 'list'; rows?: number }) {
  const { t } = useI18n();
  return (
    <div className={`skeleton ${kind}`} role="status" aria-busy="true" aria-label={t('busy.loading')}>
      {Array.from({ length: rows }, (_, i) => {
        const w = { '--w': SK_WIDTHS[i % SK_WIDTHS.length] } as CSSProperties;
        const w2 = { '--w': SK_WIDTHS[(i + 3) % SK_WIDTHS.length] } as CSSProperties;
        return kind === 'table' ? (
          <div className="sk-row" key={i} aria-hidden="true">
            <span className="sk box" />
            <span className="sk thumb" />
            <span className="sk line" style={w} />
            <span className="sk pill" />
          </div>
        ) : (
          <div className="sk-row" key={i} aria-hidden="true">
            <span className="sk dot" />
            <span className="sk-text">
              <span className="sk line" style={w} />
              <span className="sk line sub" style={w2} />
            </span>
          </div>
        );
      })}
    </div>
  );
}

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled):not([type=hidden]), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * Keyboard focus for a dialog: it moves into the dialog when it opens (to a field marked
 * autoFocus, else to the dialog itself, never to a button that Enter would press by mistake),
 * Tab and Shift+Tab stay inside it, and when it closes focus goes back to what had it before.
 * Returns the keydown handler for the dialog box.
 */
export function useDialogFocus(box: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = box.current;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    return () => {
      // Only when nothing else took focus (a dialog opened from this one keeps it).
      const now = document.activeElement;
      if ((!now || now === document.body) && opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return useCallback((e: ReactKeyboardEvent) => {
    if (e.key !== 'Tab' || !box.current) return;
    const items = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
    if (!items.length) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const at = document.activeElement;
    if (e.shiftKey && (at === first || at === box.current)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
  }, []);
}

export function Toast({ text, onDone, className }: { text: string; onDone: () => void; className?: string }) {
  useEffect(() => {
    // Longer messages stay a little longer, so there is time to read them.
    const id = setTimeout(onDone, Math.min(9000, Math.max(4000, text.length * 60)));
    return () => clearTimeout(id);
  }, [text]);
  return <div className={`toast${className ? ` ${className}` : ''}`} role="status">{text}</div>;
}

export function LanguagePicker() {
  const { lang, setLang, t } = useI18n();
  return (
    <select aria-label={t('settings.language')} title={t('settings.language')} value={lang} onChange={(e) => isLang(e.target.value) && setLang(e.target.value)}>
      {LANGUAGES.map((l) => (
        <option key={l.code} value={l.code}>
          {l.name}
        </option>
      ))}
    </select>
  );
}

export function Brand({ subtitle }: { subtitle?: string }) {
  return (
    <div className="brand">
      <img src="logo-mono.svg" alt="" />
      <div>
        <h1>MiniVault</h1>
        {subtitle && <div className="muted">{subtitle}</div>}
      </div>
      <div className="spacer" />
      <div className="brand-tools">
        <GuideButton />
        <ThemePicker />
        <LanguagePicker />
      </div>
    </div>
  );
}

export function basename(p: string): string {
  return p.split('/').pop() ?? p;
}

export function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

/**
 * The bar above a table that stays in view when the table scrolls. It tells the table header
 * how tall it is (--bar-h), so the header sticks just below it instead of covering it.
 */
export function StickyBar({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    const set = () => parent.style.setProperty('--bar-h', `${el.offsetHeight}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => {
      ro.disconnect();
      parent.style.removeProperty('--bar-h');
    };
  }, []);
  return <div ref={ref} className="structure-bar">{children}</div>;
}

/**
 * A ref that keeps the element's height in a CSS variable on its parent (e.g. the floating
 * action bar, so the lists end above it). A callback ref, so it also works for an element
 * that appears after the first render.
 */
export function useHeightVar(name: string) {
  const ro = useRef<ResizeObserver | null>(null);
  return useCallback((el: HTMLElement | null) => {
    ro.current?.disconnect();
    ro.current = null;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    const set = () => parent.style.setProperty(name, `${el.offsetHeight}px`);
    set();
    ro.current = new ResizeObserver(set);
    ro.current.observe(el);
  }, [name]);
}
