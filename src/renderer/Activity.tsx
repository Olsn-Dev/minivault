// The Activity tab: what the team has checked in, moved, deleted and released, newest first.
import type { ActivityEntry } from '../core/vault.ts';
import { useI18n } from './i18n.tsx';
import { EmptyState, basename, Skeleton } from './ui.tsx';

const MAX_FILES = 6;

export function ActivityTab({ entries, seen, onFile }: { entries: ActivityEntry[] | null; seen: string | null; onFile(path: string): void }) {
  const { t, lang } = useI18n();
  if (!entries) return <Skeleton kind="list" rows={6} />;
  if (!entries.length) return <EmptyState icon="activity" text={t('activity.empty')} />;
  const locale = lang === 'sv' ? 'sv-SE' : 'en-GB';
  const day = (d: Date) => {
    const today = new Date();
    const y = new Date(today);
    y.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return t('activity.today');
    if (d.toDateString() === y.toDateString()) return t('activity.yesterday');
    return d.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' });
  };
  // One floating module per day (wish 18): the day's name on top, its entries inside.
  const days: { label: string; entries: ActivityEntry[] }[] = [];
  for (const e of entries) {
    const label = day(new Date(e.date));
    if (days.at(-1)?.label === label) days.at(-1)!.entries.push(e);
    else days.push({ label, entries: [e] });
  }
  return (
    <div className="activity fade-in">
      {days.map(({ label, entries: list }) => (
        <section key={label} className="activity-group">
          <div className="activity-day">{label}</div>
          {list.map((e) => {
            const d = new Date(e.date);
            const isNew = seen !== null && Date.parse(e.date) > Date.parse(seen);
            return (
              <div key={`${e.kind}-${e.commit}-${e.files[0]?.path}-${e.revision ?? ''}`} className={`activity-item ${isNew ? 'new' : ''}`}>
                <span className="muted small time">{d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</span>
                <div className="grow">
                  <div>
                    <b>{e.author}</b>{' '}
                    {e.kind === 'release'
                      ? <><span className="tag ok">{t('activity.released', { revision: e.revision ?? '' })}</span> <button className="link" onClick={() => onFile(e.files[0].path)}>{basename(e.files[0].path)}</button></>
                      : <span>{e.message}</span>}
                  </div>
                  {e.kind === 'release' && e.message && <div className="muted small">{e.message}</div>}
                  {e.kind === 'commit' && (
                    <div className="small activity-files">
                      {e.files.filter((f) => basename(f.path) !== '.keep').slice(0, MAX_FILES).map((f) => (
                        <span key={f.path}>
                          {f.change === 'deleted' ? <span className="muted">{basename(f.path)}</span> : <button className="link" onClick={() => onFile(f.path)}>{basename(f.path)}</button>}
                          <span className="muted"> ({f.change === 'moved' ? t('change.moved', { from: f.from ?? '' }) : t(`change.${f.change}`)})</span>
                        </span>
                      ))}
                      {e.files.length > MAX_FILES && <span className="muted">{t('activity.more', { count: e.files.length - MAX_FILES })}</span>}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}
