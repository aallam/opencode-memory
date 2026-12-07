import { createHash } from "node:crypto";

const DEFAULT_MAX_BYTES = 40 * 1024;
const DEFAULT_MAX_LINES = 1_900;

/** Limits and identity applied when serializing a tool result. */
export interface BoundOptions {
  maxBytes?: number;
  maxLines?: number;
  /**
   * Stable identifier for the query or read that produced the value. A continuation is
   * returned only when the caller supplies one, because a page's own hash changes when
   * the page is trimmed.
   */
  queryHash?: string;
}

/** A serialized result plus pagination metadata. */
export interface BoundResult {
  content: string;
  trimmed: boolean;
  continuation?: string;
}

/** Unit of a continuation offset. */
export type CursorUnit = "items" | "bytes";

interface Cursor {
  unit: CursorUnit;
  offset: number;
  queryHash: string;
}

function fitsBytes(content: string, maxBytes: number): boolean {
  return Buffer.byteLength(content, "utf8") <= maxBytes;
}

function logicalLines(value: unknown): number {
  if (typeof value === "string") return value.split("\n").length;
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => sum + logicalLines(item), 1);
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).reduce((sum, item) => sum + logicalLines(item), 1);
  }
  return 1;
}

function fitsValue(value: unknown, maxBytes: number, maxLines: number): boolean {
  return fitsBytes(JSON.stringify(value), maxBytes) && logicalLines(value) <= maxLines;
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function continuation(
  unit: CursorUnit,
  offset: number,
  queryHash: string | undefined,
): string | undefined {
  return queryHash === undefined ? undefined : encodeCursor({ unit, offset, queryHash });
}

function safeUtf8Prefix(
  content: string,
  maxBytes: number,
): { text: string; offset: number; complete: boolean } {
  const buffer = Buffer.from(content, "utf8");
  let cut = Math.min(maxBytes, buffer.length);
  while (cut > 0 && cut < buffer.length && (buffer[cut]! & 0xc0) === 0x80) {
    cut -= 1;
  }
  return {
    text: buffer.subarray(0, cut).toString("utf8"),
    offset: cut,
    complete: cut >= buffer.length,
  };
}

function truncatedResult(value: unknown, maxBytes: number, queryHash?: string): BoundResult {
  const prefix = safeUtf8Prefix(JSON.stringify(value), maxBytes);
  return {
    content: prefix.text,
    trimmed: true,
    ...(prefix.complete ? {} : { continuation: continuation("bytes", prefix.offset, queryHash) }),
  };
}

function trimArray(
  value: unknown,
  key: string | null,
  maxBytes: number,
  maxLines: number,
  queryHash?: string,
): BoundResult {
  const array =
    key === null ? (value as unknown[]) : ((value as Record<string, unknown>)[key] as unknown[]);
  let low = 0;
  let high = array.length;

  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate =
      key === null
        ? array.slice(0, middle)
        : { ...(value as Record<string, unknown>), [key]: array.slice(0, middle) };
    if (fitsValue(candidate, maxBytes, maxLines)) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }

  if (low === 0) {
    return truncatedResult(value, maxBytes, queryHash);
  }

  const candidate =
    key === null
      ? array.slice(0, low)
      : { ...(value as Record<string, unknown>), [key]: array.slice(0, low) };
  if (!fitsValue(candidate, maxBytes, maxLines)) {
    return truncatedResult(value, maxBytes, queryHash);
  }

  return {
    content: JSON.stringify(candidate),
    trimmed: true,
    ...(queryHash === undefined ? {} : { continuation: continuation("items", low, queryHash) }),
  };
}

interface StringSlot {
  parent: Record<string, unknown> | unknown[];
  key: string | number;
  text: string;
}

function largestString(
  value: unknown,
  parent?: Record<string, unknown> | unknown[],
  key?: string | number,
): StringSlot | undefined {
  if (typeof value === "string") {
    return parent !== undefined && key !== undefined ? { parent, key, text: value } : undefined;
  }

  if (Array.isArray(value)) {
    let best: StringSlot | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const found = largestString(value[index], value, index);
      if (found && (!best || logicalLines(found.text) > logicalLines(best.text))) best = found;
    }
    return best;
  }

  if (value !== null && typeof value === "object") {
    let best: StringSlot | undefined;
    const record = value as Record<string, unknown>;
    for (const [entryKey, entry] of Object.entries(record)) {
      const found = largestString(entry, record, entryKey);
      if (found && (!best || logicalLines(found.text) > logicalLines(best.text))) best = found;
    }
    return best;
  }

  return undefined;
}

function trimLargestString(value: unknown, maxLines: number): unknown {
  if (typeof value === "string") {
    return value.split("\n").slice(0, maxLines).join("\n");
  }

  if (value === null || typeof value !== "object") return value;

  const clone = JSON.parse(JSON.stringify(value)) as Record<string, unknown> | unknown[];
  const slot = largestString(clone);
  if (!slot) return clone;

  const stringLines = logicalLines(slot.text);
  const overhead = Math.max(0, logicalLines(clone) - stringLines);
  const target = Math.max(1, maxLines - overhead);
  const lines = slot.text.split("\n");
  if (lines.length <= target) return clone;

  (slot.parent as Record<string | number, unknown>)[slot.key] = lines.slice(0, target).join("\n");
  return clone;
}

/** Serializes a value and trims it to the byte and logical-line budgets. */
export function boundResult(value: unknown, options: BoundOptions = {}): BoundResult {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;

  if (fitsValue(value, maxBytes, maxLines)) {
    return { content: JSON.stringify(value), trimmed: false };
  }

  if (Array.isArray(value)) {
    return trimArray(value, null, maxBytes, maxLines, options.queryHash);
  }

  if (value !== null && typeof value === "object") {
    let bestKey: string | undefined;
    let bestLength = -1;
    for (const [key, entry] of Object.entries(value)) {
      if (Array.isArray(entry) && entry.length > bestLength) {
        bestKey = key;
        bestLength = entry.length;
      }
    }
    if (bestKey !== undefined) {
      return trimArray(value, bestKey, maxBytes, maxLines, options.queryHash);
    }
  }

  if (logicalLines(value) > maxLines) {
    const trimmed = trimLargestString(value, maxLines);
    const content = JSON.stringify(trimmed);
    if (fitsBytes(content, maxBytes)) {
      return { content, trimmed: true };
    }
    return truncatedResult(trimmed, maxBytes, options.queryHash);
  }

  return truncatedResult(value, maxBytes, options.queryHash);
}

const TIME_UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** Converts a relative duration or ISO date into epoch milliseconds. */
export function parseTimeBound(input: string, now = Date.now()): number {
  const value = input.trim();
  if (value === "now") return now;

  const relative = /^(\d+)(ms|s|m|h|d|w)$/.exec(value);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = TIME_UNITS[relative[2] ?? ""];
    if (unit !== undefined && Number.isFinite(amount)) return now - amount * unit;
  }

  if (/^\d+$/.test(value)) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric < 1_000_000_000_000 ? numeric * 1_000 : numeric;
  }

  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed)) return parsed;

  throw new Error(`invalid time bound: ${input}`);
}

/** Returns a stable SHA-1 identifier for a tuple of strings. */
export function hashId(parts: string[]): string {
  return createHash("sha1").update(parts.join("\u0000")).digest("hex");
}

/** Returns a whitespace-collapsed snippet around the first query match. */
export function snippet(text: string, query: string, width = 200): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized === "") return "";

  const limit = Math.max(1, Math.floor(width));
  if (query === "") {
    return normalized.length <= limit ? normalized : `${normalized.slice(0, limit)}...`;
  }

  const index = normalized.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) {
    return normalized.length <= limit ? normalized : `${normalized.slice(0, limit)}...`;
  }

  const start = Math.max(0, index - Math.floor(limit / 3));
  const end = Math.min(normalized.length, start + limit);
  return `${start > 0 ? "..." : ""}${normalized.slice(start, end)}${end < normalized.length ? "..." : ""}`;
}
