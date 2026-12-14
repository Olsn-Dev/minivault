// Review workflow helpers shared by the core and the interface. No Node modules here.

export type ReviewState = 'open' | 'approved' | 'rejected' | 'withdrawn';

/** A request to review one version of a file before it is released. */
export interface Review {
  id: string;
  path: string;
  /** Content id (Git blob) of the version to review. A new check-in makes the review out of date. */
  blob: string;
  requestedBy: string;
  requestedAt: string;
  /** Who is asked to review (GitHub login); empty = anyone except the requester. */
  reviewer?: string;
  message: string;
  state: ReviewState;
  decidedBy?: string;
  decidedAt?: string;
  decision?: string;
}

/** The newest review of a file, or undefined. */
export function latestReview(reviews: Review[], p: string): Review | undefined {
  let best: Review | undefined;
  for (const r of reviews) if (r.path === p && (!best || r.requestedAt > best.requestedAt)) best = r;
  return best;
}

/**
 * Where a file stands in the review workflow, given the content it has on the server now:
 * in work (no review of this version), waiting for review, approved, or rejected.
 */
export function reviewState(reviews: Review[], p: string, blob: string | undefined): { state: 'work' | 'open' | 'approved' | 'rejected'; review?: Review } {
  const r = latestReview(reviews, p);
  if (!r || !blob || r.blob !== blob || r.state === 'withdrawn') return { state: 'work', review: r && r.blob === blob ? r : undefined };
  return { state: r.state, review: r };
}

/**
 * The people a to-do is for (wish 2). `assignees` holds them all and `assignee` the first, which
 * is what 1.x reads and changes: when 1.x has changed `assignee`, the list no longer starts with
 * it, and the one person 1.x chose wins.
 */
export function assigneesOf(n: { assignee?: string; assignees?: string[] }): string[] {
  if (!n.assignee) return [];
  return n.assignees?.length && n.assignees[0] === n.assignee ? n.assignees : [n.assignee];
}

/** Logins mentioned as @login in a text. */
export function mentions(text: string): string[] {
  return [...new Set([...text.matchAll(/(?:^|[^\w@.-])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/g)].map((m) => m[1].toLowerCase()))];
}

