// Theme choice and the getting-started guide, available on every screen.
import { Icon, TileIcon } from './icons.tsx';
import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { MessageKey } from '../i18n/index.ts';
import type { Theme } from '../shared/api.ts';
import { mv } from './api.ts';
import { useI18n } from './i18n.tsx';
import { Modal } from './ui.tsx';

interface Prefs {
  theme: Theme;
  setTheme(theme: Theme): void;
  openGuide(): void;
}

const Ctx = createContext<Prefs | null>(null);

export function PrefsProvider({ initialTheme, showGuide, children }: { initialTheme: Theme; showGuide: boolean; children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(initialTheme);
  const [guide, setGuide] = useState(showGuide);
  const value: Prefs = {
    theme,
    setTheme(next) {
      setThemeState(next);
      void mv.setTheme(next);
    },
    openGuide: () => setGuide(true),
  };
  return (
    <Ctx.Provider value={value}>
      {children}
      {guide && <Guide onClose={() => { setGuide(false); void mv.setTutorialSeen(); }} />}
    </Ctx.Provider>
  );
}

export function usePrefs(): Prefs {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('usePrefs must be used inside PrefsProvider');
  return ctx;
}

// ----- Glass level (this computer only) -----

const GLASS_KEY = 'mv.glassLevel';
export const GLASS_DEFAULT = 6;
export const GLASS_MAX = 11;

export function loadGlass(): number {
  const n = Number(localStorage.getItem(GLASS_KEY));
  return Number.isInteger(n) && n >= 1 && n <= GLASS_MAX ? n : GLASS_DEFAULT;
}

/** Sets the glass level on the page: --gl from 0 to 10, and "super" at the top. */
export function applyGlass(level: number): void {
  const root = document.documentElement;
  root.style.setProperty('--gl', String(level - 1));
  if (level === GLASS_MAX) root.dataset.glass = 'super';
  else delete root.dataset.glass;
}

export function GlassPicker() {
  const { t } = useI18n();
  const [level, setLevel] = useState(loadGlass);
  const change = (n: number) => {
    setLevel(n);
    applyGlass(n);
    localStorage.setItem(GLASS_KEY, String(n));
  };
  const name = level === GLASS_MAX ? t('glass.super') : String(level);
  return (
    <label className="glass-level">
      <input type="range" min={1} max={GLASS_MAX} step={1} value={level} aria-label={t('glass.title')} aria-valuetext={name}
        onChange={(e) => change(Number(e.target.value))} />
      <output className={level === GLASS_MAX ? 'super' : ''}>{name}</output>
    </label>
  );
}

const MODULES_KEY = 'mv.modules';
/** Floating glass modules for the lists (wish 18): on unless turned off in Settings. */
export const loadModules = (): boolean => localStorage.getItem(MODULES_KEY) !== 'off';
export function applyModules(on: boolean): void {
  document.documentElement.dataset.modules = on ? 'on' : 'off';
}

/** Floating modules or one plain list, chosen in Settings (this computer only). */
export function ModulesPicker() {
  const { t } = useI18n();
  const [on, setOn] = useState(loadModules);
  const change = (next: boolean) => {
    setOn(next);
    applyModules(next);
    localStorage.setItem(MODULES_KEY, next ? 'on' : 'off');
  };
  return (
    <div className="seg fit" role="radiogroup" aria-label={t('modules.title')}>
      {([true, false] as const).map((k) => (
        <button key={String(k)} role="radio" aria-checked={on === k} className={on === k ? 'on' : ''} onClick={() => change(k)}>{t(k ? 'modules.on' : 'modules.off')}</button>
      ))}
    </div>
  );
}

// ----- Layout preview: the menu in a bar at the top, or in the sidebar (this computer only) -----

const LAYOUT_KEY = 'mv.layout';
export type Layout = 'side' | 'top';
export const loadLayout = (): Layout => (localStorage.getItem(LAYOUT_KEY) === 'side' ? 'side' : 'top');
export function applyLayout(l: Layout): void {
  document.documentElement.dataset.layout = l;
  window.dispatchEvent(new Event('mv-layout'));
}
/** The layout on the page now; the page re-renders when the choice in Settings changes it. */
export function useLayout(): Layout {
  return useSyncExternalStore(
    (cb) => {
      window.addEventListener('mv-layout', cb);
      return () => window.removeEventListener('mv-layout', cb);
    },
    () => (document.documentElement.dataset.layout === 'side' ? 'side' : 'top'),
  );
}

export function LayoutPicker() {
  const { t } = useI18n();
  const [l, setL] = useState<Layout>(loadLayout);
  const change = (next: Layout) => {
    setL(next);
    applyLayout(next);
    localStorage.setItem(LAYOUT_KEY, next);
  };
  return (
    <div className="seg fit" role="radiogroup" aria-label={t('layout.title')}>
      {(['top', 'side'] as const).map((k) => (
        <button key={k} role="radio" aria-checked={l === k} className={l === k ? 'on' : ''} onClick={() => change(k)}>{t(`layout.${k}`)}</button>
      ))}
    </div>
  );
}

const BACKDROP_KEY = 'mv.backdrop';
/** The colour field behind the glass: off unless turned on in Settings. */
export const loadBackdrop = (): boolean => localStorage.getItem(BACKDROP_KEY) === 'colour';
export function applyBackdrop(colour: boolean): void {
  if (colour) delete document.documentElement.dataset.backdrop;
  else document.documentElement.dataset.backdrop = 'plain';
}

/** Coloured or plain background behind the glass, chosen in Settings (this computer only). */
export function BackdropPicker() {
  const { t } = useI18n();
  const [colour, setColour] = useState(loadBackdrop);
  const change = (next: boolean) => {
    setColour(next);
    applyBackdrop(next);
    localStorage.setItem(BACKDROP_KEY, next ? 'colour' : 'plain');
  };
  return (
    <div className="seg fit" role="radiogroup" aria-label={t('backdrop.title')}>
      {([true, false] as const).map((k) => (
        <button key={String(k)} role="radio" aria-checked={colour === k} className={colour === k ? 'on' : ''} onClick={() => change(k)}>{t(k ? 'backdrop.on' : 'backdrop.off')}</button>
      ))}
    </div>
  );
}

const DENSITY_KEY = 'mv.density';
export type Density = 'comfortable' | 'compact';
export const loadDensity = (): Density => (localStorage.getItem(DENSITY_KEY) === 'compact' ? 'compact' : 'comfortable');
export function applyDensity(d: Density): void {
  if (d === 'compact') document.documentElement.dataset.density = 'compact';
  else delete document.documentElement.dataset.density;
}

/** Roomy or compact lists, chosen in Settings (this computer only). */
export function DensityPicker() {
  const { t } = useI18n();
  const [d, setD] = useState(loadDensity);
  const change = (next: Density) => {
    setD(next);
    applyDensity(next);
    localStorage.setItem(DENSITY_KEY, next);
  };
  return (
    <div className="seg fit" role="radiogroup" aria-label={t('density.title')}>
      {(['comfortable', 'compact'] as const).map((k) => (
        <button key={k} role="radio" aria-checked={d === k} className={d === k ? 'on' : ''} onClick={() => change(k)}>{t(`density.${k}`)}</button>
      ))}
    </div>
  );
}

const THEME_ICON: Record<Theme, string> = { light: '☀', dark: '☾', system: '◐' };

export function ThemePicker() {
  const { t } = useI18n();
  const { theme, setTheme } = usePrefs();
  return (
    <select aria-label={t('settings.theme')} title={t('settings.theme')} value={theme} onChange={(e) => setTheme(e.target.value as Theme)}>
      {(['light', 'dark', 'system'] as const).map((k) => (
        <option key={k} value={k}>{THEME_ICON[k]} {t(`theme.${k}`)}</option>
      ))}
    </select>
  );
}

export function GuideButton() {
  const { t } = useI18n();
  const { openGuide } = usePrefs();
  return <button className="nav-btn" onClick={openGuide} title={t('guide.title')}><TileIcon name="guide" /> <span className="nav-label">{t('guide.button')}</span></button>;
}

// ----- The guide -----

type StepKey = 'welcome' | 'vault' | 'latest' | 'checkout' | 'save' | 'checkin' | 'notes' | 'release' | 'more';

function StepVisual({ step }: { step: StepKey }) {
  const { t } = useI18n();
  switch (step) {
    case 'welcome':
      return <img className="guide-logo" src="logo-mono.svg" alt="" />;
    case 'vault':
      return (
        <div className="tabs guide-wide">
          <button className="active" tabIndex={-1}>{t('picker.connectTab')}</button>
          <button tabIndex={-1}>{t('picker.createTab')}</button>
        </div>
      );
    case 'latest':
      return (
        <div className="row">
          <button className="primary" tabIndex={-1}>{t('action.getLatest')}</button>
          <span className="tag info">{t('tag.newer')}</span>
        </div>
      );
    case 'checkout':
      return (
        <div className="guide-pills">
          <span className="pill available"><span className="pill-dot" aria-hidden="true" />{t('state.available')}</span>
          <span className="pill mine"><Icon name="lock" size={12} />{t('state.lockedByMe')}</span>
          <span className="pill other"><Icon name="lock" size={12} />{t('state.lockedByOther', { owner: 'Alex' })}</span>
        </div>
      );
    case 'save':
      return (
        <div className="row">
          <button tabIndex={-1}>{t('action.snapshot')}</button>
          <span className="muted small">→ {t('history.snapshots')}</span>
        </div>
      );
    case 'checkin':
      return (
        <div className="row">
          <button className="primary" tabIndex={-1}>{t('action.checkin')}</button>
          <span className="tag warn">{t('tag.modified')}</span>
          <span>→</span>
          <span className="pill available"><span className="pill-dot" aria-hidden="true" />{t('state.available')}</span>
        </div>
      );
    case 'notes':
      return (
        <div className="note todo guide-wide">
          <div className="row note-head">
            <input type="checkbox" readOnly tabIndex={-1} />
            <b>Alex</b>
            <span className="tag info">{t('notes.todo')}</span>
          </div>
          <div className="note-text">{t('guide.notes.example')}</div>
        </div>
      );
    case 'release':
      return (
        <div className="row guide-revs">
          <span className="rev">A</span><span>→</span><span className="rev">B</span><span>→</span><span className="rev">C</span>
          <span className="tag ok">{t('tag.released')}</span>
        </div>
      );
    case 'more':
      return (
        <div className="vault-tabs guide-tabs">
          {(['files', 'structure', 'todo', 'activity'] as const).map((k, i) => (
            <button key={k} className={i === 1 ? 'tab on' : 'tab'} tabIndex={-1}>{t(`tab.${k}`)}</button>
          ))}
        </div>
      );
  }
}

const STEPS: StepKey[] = ['welcome', 'vault', 'latest', 'checkout', 'save', 'checkin', 'notes', 'release', 'more'];

export function Guide({ onClose }: { onClose(): void }) {
  const { t } = useI18n();
  const [i, setI] = useState(0);
  const step = STEPS[i];
  const last = i === STEPS.length - 1;
  return (
    <Modal title={t(`guide.${step}.title` as MessageKey)} onClose={onClose} wide
      footer={
        <>
          <span className="muted small grow">{t('guide.step', { n: i + 1, total: STEPS.length })}</span>
          {!last && <button className="link" onClick={onClose}>{t('guide.skip')}</button>}
          {i > 0 && <button onClick={() => setI(i - 1)}>{t('guide.back')}</button>}
          <button className="primary" autoFocus onClick={() => (last ? onClose() : setI(i + 1))}>{last ? t('guide.done') : t('guide.next')}</button>
        </>
      }>
      <div className="guide-visual"><StepVisual step={step} /></div>
      <p className="guide-text">{t(`guide.${step}.text` as MessageKey)}</p>
      <div className="guide-dots" aria-hidden="true">
        {STEPS.map((k, n) => <button key={k} className={n === i ? 'on' : ''} tabIndex={-1} onClick={() => setI(n)} />)}
      </div>
    </Modal>
  );
}
