// How versions and properties are shown. No Node modules: the interface uses this too.

/**
 * A file's version as shown to people: the latest released revision and the number of
 * check-ins since, like "B.4". Just "B" is the released version itself; "–.3" is the third
 * check-in of a file that has never been released.
 */
export function versionLabel(revision: string | undefined, version: number | undefined): string {
  if (version === undefined) return revision ?? '–';
  if (revision && version === 0) return revision;
  return `${revision ?? '–'}.${version}`;
}

/** Property names that usually hold the part number, in order of preference (case is ignored). */
const PART_NUMBER = ['part number', 'partnumber', 'part no', 'part no.', 'partno', 'artikelnummer', 'artikelnr', 'artnr', 'art.nr', 'number', 'nummer', 'item number', 'drawing number', 'ritningsnummer'];
const DESCRIPTION = ['description', 'beskrivning', 'benämning', 'title', 'titel', 'name', 'namn'];
const MATERIAL = ['material'];

function pick(props: Record<string, string> | undefined, names: string[]): string | undefined {
  if (!props) return undefined;
  const lower = new Map(Object.entries(props).map(([k, v]) => [k.trim().toLowerCase(), v]));
  for (const n of names) {
    const v = lower.get(n);
    if (v) return v;
  }
  return undefined;
}

export const partNumber = (p?: Record<string, string>) => pick(p, PART_NUMBER);
export const description = (p?: Record<string, string>) => pick(p, DESCRIPTION);
export const material = (p?: Record<string, string>) => pick(p, MATERIAL);

/** The names MiniVault writes into SolidWorks files (when that is turned on). */
export const PROP_REVISION = 'Revision';
export const PROP_VERSION = 'Version';
