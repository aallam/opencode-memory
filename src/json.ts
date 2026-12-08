/** Parses JSON with a fallback for malformed stored values. */
export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** Parses a JSON-encoded citation object. */
export function parseCitation(
  value: string | null | undefined,
): Record<string, unknown> | undefined {
  const parsed = parseJson<unknown>(value, undefined);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

const MAX_CITATION_ITEMS = 200;

/** Caps large citation arrays so one record cannot exhaust a tool result budget. */
export function boundCitation(
  citation: Record<string, unknown> | undefined,
  maxItems = MAX_CITATION_ITEMS,
): Record<string, unknown> | undefined {
  if (!citation) return undefined;
  const copy: Record<string, unknown> = { ...citation };
  for (const [key, value] of Object.entries(copy)) {
    if (!Array.isArray(value) || value.length <= maxItems) continue;
    copy[key] = value.slice(0, maxItems);
    copy[`${key}Omitted`] = value.length - maxItems;
  }
  return copy;
}
