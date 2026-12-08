import type { Writer } from "../index/writer";
import type { Store } from "../index/store";
import type { Options } from "../options";
import { escapeLike } from "../sql";

/** Runtime services shared by the memory tools. */
export interface ToolDeps {
  store?: Store;
  storeError?: string;
  options: Options;
  writer?: Writer;
  opencodeDbPath: string;
  project?: string;
  directory?: string;
  index?: () => { ready: boolean; indexing: boolean; lastScanAt?: number };
  isChildSession: (sessionID: string) => Promise<boolean>;
}

/** A tool result whose content is bounded JSON. */
export interface ToolResult {
  content: string;
}

/** Serializes a successful tool payload. */
export function ok(payload: Record<string, unknown>): ToolResult {
  return { content: JSON.stringify({ ok: true, ...payload }) };
}

/** Serializes a structured tool error without throwing into OpenCode. */
export function fail(error: unknown): ToolResult {
  return { content: JSON.stringify({ ok: false, error: describeError(error) }) };
}

/** Returns the store or throws the recorded open failure. */
export function requireStore(deps: ToolDeps): Store {
  if (!deps.store) throw new Error(deps.storeError ?? "memory index is unavailable");
  return deps.store;
}

export { normalizeSessionId } from "../session-id";
export { escapeLike };

/** Returns true when the tool call belongs to a child session. */
export async function rejectChildSession(
  deps: ToolDeps,
  sessionID: string,
): Promise<ToolResult | undefined> {
  try {
    if (await deps.isChildSession(sessionID)) {
      return fail("memory tools are only available to the primary session");
    }
  } catch {
    // If the parent lookup fails, allow the call; hiding is a convenience, not a security boundary.
  }
  return undefined;
}

export { boundCitation, parseCitation, parseJson } from "../json";

/** Builds an exact-or-descendant project predicate for an aliased table. */
export function projectPredicate(
  project: string,
  alias: string,
): { sql: string; params: string[] } {
  return {
    sql: `(${alias}.project = ? OR ${alias}.project LIKE ? ESCAPE '\\')`,
    params: [project, `${escapeLike(project)}/%`],
  };
}

/** Collapses whitespace and returns a short description. */
export function firstLine(value: string | null | undefined, max = 160): string {
  if (!value) return "";
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= max ? normalized : `${normalized.slice(0, max)}...`;
}

/** Returns a human-readable error message. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Encodes an offset cursor for a tool-level list. */
export function encodeOffsetCursor(offset: number, queryHash: string): string {
  return Buffer.from(JSON.stringify({ offset, queryHash }), "utf8").toString("base64url");
}

/** Decodes a tool-level offset cursor and rejects a changed query. */
export function decodeOffsetCursor(cursor: string | undefined, queryHash: string): number {
  if (!cursor) return 0;
  let parsed: { offset?: unknown; queryHash?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      offset?: unknown;
      queryHash?: unknown;
    };
  } catch {
    throw new Error("invalid cursor");
  }
  if (parsed.queryHash !== queryHash) throw new Error("cursor does not match the current query");
  if (typeof parsed.offset !== "number" || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
    throw new Error("invalid cursor offset");
  }
  return parsed.offset;
}
