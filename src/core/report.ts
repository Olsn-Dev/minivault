// Builds the link to a new GitHub issue for MiniVault, filled in from the app: the bug report
// or feature request form (.github/ISSUE_TEMPLATE) with the version, the system and, for an
// error, the message. Nothing is sent: the person sees the form on GitHub, can change
// everything, and decides whether to submit it. No vault names, tokens or home folders.

import { redact } from './redact.ts';

export const ISSUES_URL = 'https://github.com/Olsn-Dev/minivault/issues/new';

/** Kept well below what browsers and GitHub accept in a link. */
const MAX_LOG = 3000;

export interface ReportInput {
  kind: 'bug' | 'idea';
  version: string;
  /** process.platform and os.release(). */
  platform: string;
  release: string;
  /** The error message (in English) when reporting from an error. */
  error?: string;
  /** Words to hide, e.g. the vault's owner and name. */
  hide?: string[];
}

/** The option of the template's "Operating system" field. */
export function osLabel(platform: string, release: string): string {
  if (platform === 'darwin') return 'macOS (Apple silicon)';
  if (platform === 'win32') {
    // Windows 11 reports itself as 10.0 with build 22000 or later.
    const build = Number(release.split('.')[2]);
    return build >= 22000 ? 'Windows 11' : 'Windows 10';
  }
  return platform;
}

/** Removes secrets, home folders (with the user name) and the given words. */
export function scrub(text: string, hide: string[] = []): string {
  let s = redact(text)
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/gi, '~')
    .replace(/\/(Users|home)\/[^/\s"']+/g, '~');
  for (const w of hide.filter((w) => w.length >= 2)) {
    s = s.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[vault]');
  }
  return s;
}

export function issueUrl(input: ReportInput): string {
  const q = new URLSearchParams();
  if (input.kind === 'idea') {
    q.set('template', 'feature_request.yml');
  } else {
    q.set('template', 'bug_report.yml');
    q.set('version', input.version);
    q.set('os', osLabel(input.platform, input.release));
    if (input.error) {
      const log = scrub(input.error, input.hide).slice(0, MAX_LOG);
      q.set('log', log);
      q.set('title', `Error: ${log.split('\n')[0].slice(0, 80)}`);
    }
  }
  return `${ISSUES_URL}?${q.toString()}`;
}
