/** Converts a harness session id into the store's prefixed form. */
export function normalizeSessionId(value: string): string {
  if (/^(opencode|claude|codex):/.test(value)) return value;
  return `opencode:${value}`;
}
