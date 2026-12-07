// minivault://open?vault=owner/repo&file=path links, which open MiniVault on a file and its comments.
import type { FileLink } from './api.ts';

export function makeLink(l: FileLink): string {
  return `minivault://open?vault=${l.owner}/${l.repo}&file=${encodeURIComponent(l.file)}`;
}

export function parseLink(url: string): FileLink | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'minivault:') return null;
    const [owner, repo] = (u.searchParams.get('vault') ?? '').split('/');
    const file = u.searchParams.get('file') ?? '';
    if (!owner || !repo || !file || !/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) return null;
    return { owner, repo, file };
  } catch {
    return null;
  }
}
