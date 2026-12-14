// Right-click → Properties (wish 13, issue #12): a SolidWorks file's custom properties, shown and,
// for a file checked out by me on Windows, edited. What will change is shown before it is written.
import { useState } from 'react';
import type { ErrorInfo } from '../shared/api.ts';
import { mv } from './api.ts';
import { useI18n } from './i18n.tsx';
import { Modal, basename } from './ui.tsx';

type Row = { name: string; value: string; was?: string };

export function PropertiesDialog({ path, properties, mine, canWrite, onClose, onSaved }: {
  path: string;
  /** As read from the file (the structure index); undefined when not read yet. */
  properties: Record<string, unknown> | undefined;
  /** The file is checked out by me. */
  mine: boolean;
  /** Writing is possible here: Windows, SolidWorks found and writing turned on. */
  canWrite: boolean;
  onClose(): void;
  onSaved(): void;
}) {
  const { t, tErr } = useI18n();
  const [rows, setRows] = useState<Row[]>(() =>
    Object.entries(properties ?? {}).map(([name, v]) => ({ name, value: String(v ?? ''), was: String(v ?? '') })));
  const [step, setStep] = useState<'edit' | 'review'>('edit');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const editable = mine && canWrite;

  const changes = rows.filter((r) => r.name.trim() && r.value !== (r.was ?? ''));
  const names = rows.map((r) => r.name.trim().toLowerCase()).filter(Boolean);
  const duplicate = names.some((n, i) => names.indexOf(n) !== i);

  async function write() {
    setBusy(true);
    setError(null);
    const r = await mv.writeFileProperties(path, Object.fromEntries(changes.map((c) => [c.name.trim(), c.value])));
    setBusy(false);
    if (!r.ok) return setError(r.error);
    if (r.value.problems.length) return setProblems(r.value.problems.map((p) => p.error));
    onSaved();
    onClose();
  }

  const note = !canWrite ? t('props.cannotWrite') : !mine ? t('props.checkOutFirst') : null;
  return (
    <Modal title={t('props.dialogTitle', { name: basename(path) })} onClose={onClose} wide
      footer={step === 'edit' ? <>
        <button onClick={onClose}>{editable ? t('common.cancel') : t('common.close')}</button>
        {editable && <button className="primary" disabled={!changes.length || duplicate} onClick={() => setStep('review')}>{t('props.review', { count: changes.length })}</button>}
      </> : <>
        <button onClick={() => setStep('edit')} disabled={busy}>{t('props.back')}</button>
        <button className="primary" disabled={busy} onClick={() => void write()}>{busy ? <span className="spinner" /> : t('props.write')}</button>
      </>}>
      {note && <p className="notebox small">{note}</p>}
      {step === 'edit' ? <>
        {properties === undefined && <p className="muted small">{t('props.notRead')}</p>}
        <table className="props-table">
          <thead><tr><th>{t('props.name')}</th><th>{t('props.value')}</th><th /></tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className={r.value !== (r.was ?? '') ? 'changed' : ''}>
                <td>{r.was === undefined && editable
                  ? <input type="text" value={r.name} aria-label={t('props.name')} onChange={(e) => setRows(rows.map((x, j) => j === i ? { ...x, name: e.target.value } : x))} />
                  : <span className="prop-name">{r.name}</span>}</td>
                <td>{editable
                  ? <input type="text" value={r.value} aria-label={r.name || t('props.value')} onChange={(e) => setRows(rows.map((x, j) => j === i ? { ...x, value: e.target.value } : x))} />
                  : <span>{r.value || <span className="muted">–</span>}</span>}</td>
                <td>{editable && r.value !== (r.was ?? '') && r.was !== undefined &&
                  <button className="link small" onClick={() => setRows(rows.map((x, j) => j === i ? { ...x, value: x.was! } : x))}>{t('props.undo')}</button>}
                  {editable && r.was === undefined &&
                  <button className="tag-x" aria-label={t('props.remove')} onClick={() => setRows(rows.filter((_, j) => j !== i))}>✕</button>}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={3} className="muted small">{t('props.none')}</td></tr>}
          </tbody>
        </table>
        {editable && <button className="link" onClick={() => setRows([...rows, { name: '', value: '' }])}>+ {t('props.add')}</button>}
        {duplicate && <p className="danger-text small">{t('props.duplicate')}</p>}
      </> : <>
        <p className="small">{t('props.reviewText')}</p>
        <table className="props-table">
          <thead><tr><th>{t('props.name')}</th><th>{t('props.before')}</th><th>{t('props.after')}</th></tr></thead>
          <tbody>
            {changes.map((c) => (
              <tr key={c.name}><td className="prop-name">{c.name.trim()}</td><td className="muted">{c.was === undefined ? t('props.new') : c.was || '–'}</td><td><b>{c.value || '–'}</b></td></tr>
            ))}
          </tbody>
        </table>
        {error && <p className="banner danger small" role="alert">{tErr(error)}</p>}
        {problems.length > 0 && <p className="banner warn small" role="alert">{t('props.problems', { details: problems.join('; ') })}</p>}
      </>}
    </Modal>
  );
}
