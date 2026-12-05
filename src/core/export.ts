// Plain-text exports for people and systems outside MiniVault: a CSV file list (for a
// spreadsheet or an ERP import) and the manifest of a package of released revisions.

export interface ExportRow {
  path: string;
  revision: string;
  /** Released at (ISO time) and by whom (GitHub login), for released revisions. */
  releasedAt?: string;
  releasedBy?: string;
  comment?: string;
  commit?: string;
  state?: string;
  lockedBy?: string;
}

/**
 * The separator Excel expects for this locale: ';' where the decimal mark is a comma
 * (Swedish, German …), otherwise ','. Excel opens a CSV with the system list separator.
 */
export function csvSeparator(locale: string): ',' | ';' {
  try {
    return (1.5).toLocaleString(locale).includes(',') ? ';' : ',';
  } catch {
    return ',';
  }
}

function cell(v: string | undefined, sep: string): string {
  const s = v ?? '';
  return /["\r\n]/.test(s) || s.includes(sep) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV with a UTF-8 byte order mark, so Excel shows Å, Ä and Ö correctly. */
export function toCsv(header: string[], rows: (string | undefined)[][], sep: ',' | ';'): string {
  const lines = [header, ...rows].map((r) => r.map((c) => cell(c, sep)).join(sep));
  return '﻿' + lines.join('\r\n') + '\r\n';
}
