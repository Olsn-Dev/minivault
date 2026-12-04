import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';

declare global {
  interface Window {
    minivault: { versions(): Promise<{ git: string; lfs: string; app: string }> };
  }
}

function App() {
  const [v, setV] = useState<{ git: string; lfs: string; app: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    window.minivault.versions().then(setV, (e) => setErr(String(e)));
  }, []);
  return (
    <div>
      <h1>MiniVault</h1>
      {err && <p style={{ color: '#b42318' }}>Fel: {err}</p>}
      {!v && !err && <p>Startar…</p>}
      {v && (
        <ul>
          <li>Version: <code>{v.app}</code></li>
          <li>Inbyggd Git: <code>{v.git}</code></li>
          <li>Inbyggd Git LFS: <code>{v.lfs}</code></li>
        </ul>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
