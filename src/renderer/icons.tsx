// Small line icons (24×24, drawn with the current text color) for the sidebar.
import type { ReactNode } from 'react';

const PATHS: Record<string, ReactNode> = {
  overview: <><rect x="4" y="4" width="7" height="8" rx="1.5" /><rect x="13" y="4" width="7" height="5" rx="1.5" /><rect x="4" y="14" width="7" height="6" rx="1.5" /><rect x="13" y="11" width="7" height="9" rx="1.5" /></>,
  files: <><path d="M4 6.5A1.5 1.5 0 0 1 5.5 5h4l2 2h7A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z" /></>,
  structure: <><rect x="9" y="3.5" width="6" height="4.5" rx="1" /><rect x="3.5" y="16" width="6" height="4.5" rx="1" /><rect x="14.5" y="16" width="6" height="4.5" rx="1" /><path d="M12 8v4M6.5 16v-2a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v2" /></>,
  todo: <><rect x="4" y="4" width="16" height="16" rx="3" /><path d="m8.5 12 2.5 2.5 4.5-5" /></>,
  changes: <><path d="M7 4v16M17 4v16" /><path d="m4 8 3-4 3 4M14 16l3 4 3-4" /></>,
  comments: <><path d="M5.5 5h13A1.5 1.5 0 0 1 20 6.5v8a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 3.5V16h0A1.5 1.5 0 0 1 4 14.5v-8A1.5 1.5 0 0 1 5.5 5z" /><path d="M8 9.5h8M8 12.5h5" /></>,
  activity: <><path d="M3.5 12h4l2.5-6 4 12 2.5-6h4" /></>,
  check: <><path d="M12 3.5 19.5 6v5.5c0 4.3-3.2 7.6-7.5 9-4.3-1.4-7.5-4.7-7.5-9V6z" /><path d="m9 12 2 2 4-4" /></>,
  settings: <><path d="M9.87 5.44 10.59 3.11h2.82l.72 2.33 1 .41 2.16-1.13 1.99 1.99-1.13 2.16.41 1 2.33.72v2.82l-2.33.72-.41 1 1.13 2.16-1.99 1.99-2.16-1.13-1 .41-.72 2.33h-2.82l-.72-2.33-1-.41-2.16 1.13-1.99-1.99 1.13-2.16-.41-1-2.33-.72v-2.82l2.33-.72.41-1-1.13-2.16 1.99-1.99 2.16 1.13z" /><circle cx="12" cy="12" r="2.8" /></>,
  team: <><circle cx="9" cy="9" r="3" /><path d="M3.5 19c.6-3 2.8-4.5 5.5-4.5s4.9 1.5 5.5 4.5" /><circle cx="17" cy="9.5" r="2.3" /><path d="M16 14.6c2.3-.1 4 1.2 4.5 3.9" /></>,
  switch: <><path d="M4 8h13l-3-3M20 16H7l3 3" /></>,
  guide: <><circle cx="12" cy="12" r="8.5" /><path d="M9.8 9.5a2.3 2.3 0 0 1 4.4.9c0 1.6-2.2 1.9-2.2 3.4M12 17h.01" /></>,
  signOut: <><path d="M10 5H6a1.5 1.5 0 0 0-1.5 1.5v11A1.5 1.5 0 0 0 6 19h4M14 8l4 4-4 4M18 12H9" /></>,
  lock: <><rect x="5" y="10.5" width="14" height="9.5" rx="2" /><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5M12 14.5v2" /></>,
  download: <><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14" /></>,
  sidebar: <><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M9.5 4.5v15M6 8.5h1M6 11.5h1" /></>,
  refresh: <><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4h-4" /></>,
  upload: <><path d="M12 15.5v-11M7.5 9 12 4.5 16.5 9M5 19.5h14" /></>,
  calendar: <><rect x="4" y="5.5" width="16" height="14.5" rx="2.5" /><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4" /><path d="M8 13.5h2M14 13.5h2M8 16.5h2" /></>,
  search: <><circle cx="10.5" cy="10.5" r="6" /><path d="m15 15 4.5 4.5" /></>,
};

export type IconName = keyof typeof PATHS;

/**
 * A sidebar icon on a small coloured tile (wish 12), like the sidebar of System Settings: a white
 * glyph on a colour of its own per place. The colour comes from CSS (.tile[data-tile]).
 */
export function TileIcon({ name }: { name: IconName }) {
  return <span className="tile" data-tile={name} aria-hidden="true"><Icon name={name} size={14} /></span>;
}

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon-svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}
