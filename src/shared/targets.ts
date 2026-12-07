// What a comment is about. A comment's `path` is the vault path of a file, or one of these
// targets. They contain ':', which no vault path has (Windows does not allow it in names).

/** The comment target of a change order. */
export const changeTarget = (id: string) => `change:${id}`;
/** The comment target of an issue of the vault check (see issueKey in the renderer). */
export const checkTarget = (key: string) => `check:${key}`;
/** True for a file's vault path, false for a change order or an issue of the vault check. */
export const isFileTarget = (target: string) => !/^(change|check):/.test(target);
