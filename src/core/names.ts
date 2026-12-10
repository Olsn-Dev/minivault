// File names that cause trouble between Mac and Windows, or for SolidWorks. No file access here.

/** Windows refuses these characters in file and folder names. */
const BAD_CHARS = /[<>:"|?*\u0000-\u001f]/;
/** Windows reserves these names, with any extension. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
/**
 * Windows paths may be 260 characters long, and the vault's own folder (for example
 * C:\Users\name\Documents\MiniVault\repo\) takes part of that, so warn well before.
 */
export const LONG_PATH = 200;

export type NameProblem = 'spaceBeforeDot' | 'spaceAtEnd' | 'badChar' | 'reserved' | 'longPath' | 'caseOnly';

/** What is wrong with one path's own segments (not comparing with other files). */
export function nameProblems(p: string): NameProblem[] {
  const out = new Set<NameProblem>();
  for (const seg of p.split('/')) {
    if (/ \.[^.]+$/.test(seg)) out.add('spaceBeforeDot');
    if (/[ .]$/.test(seg) || /^ /.test(seg)) out.add('spaceAtEnd');
    if (BAD_CHARS.test(seg)) out.add('badChar');
    if (RESERVED.test(seg)) out.add('reserved');
  }
  if (p.length > LONG_PATH) out.add('longPath');
  return [...out];
}

/** Paths that differ only in upper and lower case: Windows and macOS keep only one of them. */
export function caseOnlyGroups(paths: string[]): string[][] {
  const by = new Map<string, string[]>();
  for (const p of paths) {
    const k = p.toLowerCase();
    by.set(k, [...(by.get(k) ?? []), p]);
  }
  return [...by.values()].filter((g) => g.length > 1);
}
