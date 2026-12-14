// Stands in for Electron's preload (src/main/preload.ts): gives the unchanged UI its
// `window.minivault` object. Runs before the page's own scripts. main.rs puts `METHODS`
// (API_METHODS from src/shared/api.ts) and `RUST` (the methods ported so far) in front of it.
//
// Ported methods go to the `mv` command. Every other method answers with a harmless, correctly
// shaped default so the UI renders, and is logged once: what is left to port.
(function () {
  if (window.minivault) return;
  const ported = new Set(RUST);
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const ok = (value) => ({ ok: true, value });
  const notPorted = (m) => ({ ok: false, error: { key: 'err.unexpected', params: { details: `${m} is not in v2 yet` } } });

  const myStatus = { manualAway: false, autoAway: false };
  const DEFAULTS = {
    // Plain promises (no Result).
    myStatus, setMyStatus: myStatus, takeLink: null, diagnostics: '', chooseFolder: null, folderWarning: null,
    updateProgress: { phase: 'idle', received: 0, total: 0 }, driveProgress: { running: false, done: 0, total: 0 },
    // Result methods the vault view calls while it opens.
    notes: ok({ notes: [], offline: false }),
    board: ok({ notes: [], reviews: [], changes: [], links: [], ignores: [], dismissed: [], requests: [], settings: { requireReview: false }, storage: { kind: 'github-lfs' }, offline: false }),
    presence: ok([]), activity: ok([]), snapshots: ok([]), names: ok({}), newerOf: ok([]), preview: ok(null),
    structure: ok({ nodes: {}, usedIn: {}, drawings: {}, roots: [], staleDrawings: {} }),
    folders: ok({ all: [], selected: null }), checkUpdate: ok(null),
    googleStatus: ok({ configured: false, clientFolder: '', account: null, storage: 'github-lfs' }),
  };
  // Methods that return a plain promise of nothing (setters, "open this" actions).
  const PLAIN = new Set(['setLanguage', 'setTheme', 'setTutorialSeen', 'setWriteProperties', 'setSharing', 'reportIssue', 'focusWindow',
    'cancelSignIn', 'openSignInPage', 'openInstallPage', 'signOut', 'forgetVault', 'setMenuState', 'cancelGoogleSignIn',
    'openGoogleSignInPage', 'googleSignOut', 'showInFolder', 'openBackup', 'openUpdatePage']);

  const stubbed = new Set();
  function stub(m) {
    if (!stubbed.has(m)) {
      stubbed.add(m);
      invoke('v2_log', { line: `not ported yet: ${m}` }).catch(() => {});
    }
    if (m in DEFAULTS) return Promise.resolve(structuredClone(DEFAULTS[m]));
    if (PLAIN.has(m)) return Promise.resolve(undefined);
    return Promise.resolve(notPorted(m));
  }

  // Commands from the menu bar and clicked links: main.rs calls these (src/main/preload.ts's
  // minivaultMenu and minivaultLink).
  const listeners = { menu: new Set(), link: new Set() };
  const channel = (name) => ({
    on(cb) {
      listeners[name].add(cb);
      return () => listeners[name].delete(cb);
    },
  });
  // PDF preview straight from the core (main.rs, mvfile protocol): bytes, not base64 text.
  const pdfBase = /Windows/.test(navigator.userAgent) ? 'http://mvfile.localhost/' : 'mvfile://localhost/';
  window.minivaultPdf = { url: (path) => pdfBase + String(path).split('/').map(encodeURIComponent).join('/') };
  // macOS (wish 15): the title bar is hidden and the page reaches the top edge. A strip along the
  // top moves the window (double-click zooms); styles.css makes room for the window buttons.
  if (/Mac/.test(navigator.platform)) {
    document.documentElement.dataset.titlebar = 'overlay';
    const strip = () => {
      if (document.querySelector('.titlebar-drag')) return;
      const d = document.createElement('div');
      d.className = 'titlebar-drag';
      d.setAttribute('data-tauri-drag-region', '');
      d.setAttribute('aria-hidden', 'true');
      document.body.appendChild(d);
    };
    if (document.body) strip();
    else document.addEventListener('DOMContentLoaded', strip);
  }
  window.minivaultMenu = channel('menu');
  window.minivaultLink = channel('link');
  window.__mvMenu = (command) => listeners.menu.forEach((cb) => cb(command));
  window.__mvLink = () => listeners.link.forEach((cb) => cb());

  // System notifications (VaultView's notify): WKWebView has no Notification, and WebView2's
  // asks per web page. This one goes to the shell, and stays in place even when a plugin's own
  // script tries to replace it (its commands are not allowed here).
  class MiniVaultNotification {
    constructor(title, options = {}) {
      this.onclick = null;
      invoke('v2_notify', { title: String(title), body: String(options.body ?? '') }).catch(() => {});
    }
    close() {}
    static get permission() {
      return 'granted';
    }
    static requestPermission() {
      return Promise.resolve('granted');
    }
  }
  Object.defineProperty(window, 'Notification', { value: MiniVaultNotification, writable: false, configurable: false });

  window.minivault = Object.fromEntries(
    METHODS.map((m) => [m, (...args) => (ported.has(m) ? invoke('mv', { method: m, args }) : stub(m))]),
  );
})();
