// Hides tokens, secrets and passwords in text that is meant to be shared (e.g. "Copy diagnostics").
// No Electron imports here.

/** The text with anything that looks like a token, secret or password replaced by [hidden]. */
export function redact(text: string): string {
  return text
    // user:password@ in URLs (first, so the rules below don't take the rest of the URL).
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[hidden]@')
    // GitHub tokens, Google access and refresh tokens, Google client secrets, the fake GitHub's tokens.
    .replace(/\b(gh[opsur]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]{20,}|GOCSPX-[A-Za-z0-9_-]+|tok-[A-Za-z0-9-]+)/g, '[hidden]')
    // Authorization schemes: "Bearer abc", "Basic abc", "token abc".
    .replace(/\b(bearer|basic|token)(\s+)(?!\[hidden\])[^\s"'&,]+/gi, '$1$2[hidden]')
    // key=value, key: value and "key":"value" for names that hold secrets (after a scheme, the scheme stays).
    .replace(/(token|authorization|client_secret|refresh_token|access_token|password)(["'\s:=]+)(?!(?:bearer|basic|token)\s|\[hidden\])[^\s"'&,]+/gi, '$1$2[hidden]');
}
