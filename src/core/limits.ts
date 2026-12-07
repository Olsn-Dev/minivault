// File size limits of GitHub, checked before a file is added or checked in. No Node modules here:
// the interface uses it too.

/** Files at least this large get a "large file" note (each version uploads it in full). */
export const LARGE_FILE_BYTES = 100 * 1024 ** 2;
/** Largest file in Git LFS on GitHub Free and Pro (Team: 4 GB, Enterprise Cloud: 5 GB). */
export const LFS_PLAN_LIMIT = 2 * 1024 ** 3;
/** Largest file in Git LFS on any GitHub plan. */
export const LFS_MAX_BYTES = 5 * 1024 ** 3;
/** GitHub refuses files larger than this that are not stored in Git LFS. */
export const GIT_MAX_BYTES = 100 * 1024 ** 2;
/** Files outside Git LFS get a warning above this size (GitHub warns at 50 MB). */
export const GIT_WARN_BYTES = 50 * 1024 ** 2;

/**
 * ok; large = fine but every version costs this much; plan = only GitHub Team or Enterprise
 * accept it; tooLarge = GitHub refuses it.
 */
export type SizeLevel = 'ok' | 'large' | 'plan' | 'tooLarge';

export function sizeLevel(size: number, inLfs: boolean): SizeLevel {
  if (inLfs) {
    if (size > LFS_MAX_BYTES) return 'tooLarge';
    if (size > LFS_PLAN_LIMIT) return 'plan';
    return size >= LARGE_FILE_BYTES ? 'large' : 'ok';
  }
  if (size > GIT_MAX_BYTES) return 'tooLarge';
  return size >= GIT_WARN_BYTES ? 'large' : 'ok';
}

/** 1536 -> "1.5 KB" (1024-based, like GitHub's quota). `decimal` = the decimal mark to use. */
export function formatBytes(n: number, decimal = '.'): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const s = i === 0 ? String(v) : v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2);
  return `${s.replace('.', decimal)} ${units[i]}`;
}

/** The largest picture in a comment, as base64 (about 450 KB). */
export const MAX_IMAGE_BASE64 = 600_000;
/** The most pictures in one comment. */
export const MAX_IMAGES = 4;
