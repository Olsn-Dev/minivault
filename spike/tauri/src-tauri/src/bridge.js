// Stands in for Electron's preload (src/main/preload.ts): gives the unchanged UI its
// `window.minivault` object. Runs before the page's own scripts. `METHODS` (API_METHODS from
// src/shared/api.ts) is put in front of this file by main.rs.
//
// Methods ported to Rust go to the `mv` command. Every other method answers with a harmless,
// correctly shaped default so the UI renders, and is logged once (the list is the port's scope).
(function () {
  if (window.minivault) return;
  const RUST = new Set(['appInfo', 'currentUser', 'knownVaults', 'openVault', 'closeVault', 'status']);
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const ok = (value) => ({ ok: true, value });
  const notPorted = (m) => ({ ok: false, error: { key: 'err.unexpected', params: { details: `${m} is not in the Tauri spike` } } });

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
      invoke('spike_log', { line: `stub ${m}` }).catch(() => {});
    }
    if (m in DEFAULTS) return Promise.resolve(structuredClone(DEFAULTS[m]));
    if (PLAIN.has(m)) return Promise.resolve(undefined);
    return Promise.resolve(notPorted(m));
  }

  window.minivault = Object.fromEntries(
    METHODS.map((m) => [m, (...args) => (RUST.has(m) ? invoke('mv', { method: m, args }) : stub(m))]),
  );

  // Start-up marks for the measurement: UI shell drawn, then the file list.
  const mark = (name, extra) => invoke('spike_mark', { name, at: Date.now(), extra: extra ?? 0 }).catch(() => {});
  let ui = false;
  const check = () => {
    const root = document.getElementById('root');
    if (!ui && root && root.children.length > 0 && !root.querySelector('.center .spinner')) {
      ui = true;
      mark('ui');
    }
    const rows = document.querySelectorAll('table tbody tr').length;
    if (rows > 0) {
      mark('list', rows);
      observer.disconnect();
    }
  };
  const observer = new MutationObserver(check);
  document.addEventListener('DOMContentLoaded', () => observer.observe(document.body, { childList: true, subtree: true }));
})();
