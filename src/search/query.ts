import { hashId, parseTimeBound } from "../bounded";
import { normalizeProject } from "../paths";
import { normalizeSessionId } from "../session-id";
import { escapeLike } from "../sql";
import type { SqlValue } from "../runtime/sqlite";
import type { Store } from "../index/store";
import { groupHits, rankRows, type RankRow } from "./rank";
import {
  makeCoverage,
  type SearchContext,
  type SearchIdentity,
  type SearchInput,
  type SearchLayer,
  type SearchResponse,
} from "./results";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_REGEX_LENGTH = 200;
const MAX_REGEX_CANDIDATES = 5_000;
const MAX_REGEX_MS = 250;
const MAX_REGEX_TEXT = 20_000;
const MAX_FETCH = 500;
const MAX_FETCH_HARD = 5_000;
const MAX_GROUP_FETCH = 10_000;

const STOP_WORDS = new Set([
  "and",
  "the",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "over",
  "under",
  "about",
  "what",
  "when",
  "where",
]);

const RECORDS_CTE = `
  SELECT
    t.id AS id, 'turn' AS layer, t.harness AS harness, t.kind AS kind,
    t.role AS role, t.tool_name AS tool_name, t.session_id AS session_id,
    t.project AS project, t.directory AS directory, t.time_ms AS updated_ms,
    t.text AS body_text, NULL AS doc_title, NULL AS doc_description,
    NULL AS source_path, NULL AS source_line, t.source_id AS source_id,
    t.citation AS citation, s.title AS session_title, s.parent_id AS parent_id
  FROM turns t
  LEFT JOIN sessions s ON s.id = t.session_id
  UNION ALL
  SELECT
    d.id, 'doc', d.harness, d.kind, NULL, NULL, NULL, d.project, NULL,
    d.updated_ms, d.body, d.title, d.description, d.source_path, d.source_line,
    d.source_id, d.citation, NULL, NULL
  FROM docs d
`;

interface Filters {
  where: string[];
  params: SqlValue[];
}

/** Validates and normalizes raw search arguments. */
export function parseSearchInput(raw: unknown): SearchInput {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("search input must be an object");
  }
  const value = raw as Record<string, unknown>;
  const input: SearchInput = {
    query: typeof value.query === "string" ? value.query : "",
    ...(value.layer === "turns" || value.layer === "docs" || value.layer === "all"
      ? { layer: value.layer }
      : {}),
    ...(value.harness === "opencode" ||
    value.harness === "claude" ||
    value.harness === "codex" ||
    value.harness === "shared" ||
    value.harness === "all"
      ? { harness: value.harness }
      : {}),
    ...(value.scope === "project" || value.scope === "global" || value.scope === "session"
      ? { scope: value.scope }
      : {}),
    ...(typeof value.project === "string" ? { project: value.project } : {}),
    ...(typeof value.directory === "string" ? { directory: value.directory } : {}),
    ...(typeof value.sessionID === "string" ? { sessionID: value.sessionID } : {}),
    ...(value.match === "smart" || value.match === "literal" || value.match === "regex"
      ? { match: value.match }
      : {}),
    ...(value.group === "record" || value.group === "session" || value.group === "project"
      ? { group: value.group }
      : {}),
    ...(typeof value.type === "string" ? { type: value.type } : {}),
    ...(typeof value.role === "string" ? { role: value.role } : {}),
    ...(typeof value.toolName === "string" ? { toolName: value.toolName } : {}),
    ...(typeof value.since === "string" ? { since: value.since } : {}),
    ...(typeof value.until === "string" ? { until: value.until } : {}),
    limit: clamp(value.limit, DEFAULT_LIMIT, 1, MAX_LIMIT),
    ...(typeof value.cursor === "string" ? { cursor: value.cursor } : {}),
    ...(typeof value.excludeCurrentSession === "boolean"
      ? { excludeCurrentSession: value.excludeCurrentSession }
      : {}),
    ...(typeof value.excludeFamily === "boolean" ? { excludeFamily: value.excludeFamily } : {}),
    ...(typeof value.deep === "boolean" ? { deep: value.deep } : {}),
    ...(Array.isArray(value.sessions)
      ? {
          sessions: value.sessions.filter(
            (item): item is string => typeof item === "string" && item !== "",
          ),
        }
      : {}),
    width: clamp(value.width, 200, 50, 1_000),
  };
  return input;
}

/** Resolves the effective scope, match mode, grouping, project and session ids. */
export function resolveSearchIdentity(
  input: SearchInput,
  context: SearchContext = {},
): SearchIdentity {
  const scope = input.scope ?? (context.global === false ? "project" : "global");
  const match = input.match ?? "smart";
  const group = input.group ?? "record";
  const projectInput = input.project ?? context.project ?? context.directory;
  const project = projectInput ? normalizeProject(projectInput) : undefined;
  const currentSessionID = context.sessionID ? normalizeSessionId(context.sessionID) : undefined;
  const sessionIDInput = input.sessionID ?? context.sessionID;
  const sessionID = sessionIDInput ? normalizeSessionId(sessionIDInput) : undefined;
  return {
    scope,
    match,
    group,
    ...(project ? { project } : {}),
    ...(currentSessionID ? { currentSessionID } : {}),
    ...(sessionID ? { sessionID } : {}),
  };
}

/** Stable identity for one search, excluding the cursor that pages it. */
export function computeSearchQueryHash(input: SearchInput, identity: SearchIdentity): string {
  return hashId([
    JSON.stringify({
      ...input,
      cursor: undefined,
      project: identity.project,
      scope: identity.scope,
      match: identity.match,
      group: identity.group,
    }),
  ]);
}

/** Encodes a search offset cursor. */
export function encodeSearchCursor(offset: number, queryHash: string): string {
  return encodeCursor({ offset, queryHash });
}

/** Decodes and validates a search offset cursor against the current query. */
export function decodeSearchCursor(cursor: string | undefined, queryHash: string): number {
  if (!cursor) return 0;
  let parsed: Cursor;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Cursor;
  } catch {
    throw new Error("invalid search cursor");
  }
  if (parsed.queryHash !== queryHash) {
    throw new Error("cursor does not match the current query");
  }
  if (!Number.isInteger(parsed.offset) || parsed.offset < 0) {
    throw new Error("invalid search cursor offset");
  }
  return parsed.offset;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("search aborted");
}

/**
 * Searches indexed turns and docs with lexical ranking, filters, grouping and
 * opaque offset cursors. Falls back to bounded substring search without FTS5.
 */
export async function search(
  store: Store,
  rawInput: unknown,
  context: SearchContext = {},
): Promise<SearchResponse> {
  const input = parseSearchInput(rawInput);
  const identity = resolveSearchIdentity(input, context);
  const { scope, match, group, project, currentSessionID, sessionID } = identity;
  const limit = input.limit ?? DEFAULT_LIMIT;

  throwIfAborted(context.signal);

  if (scope === "global" && context.global === false) {
    throw new Error("global scope is disabled by the plugin configuration");
  }
  if (scope === "project" && !project) {
    throw new Error("project scope requires a project or directory");
  }
  if (scope === "session" && !sessionID) {
    throw new Error("session scope requires a sessionID");
  }
  if (match === "regex" && scope === "global" && !(input.sessions && input.sessions.length > 0)) {
    throw new Error("regex search requires a project, session, or explicit sessions scope");
  }
  if (match === "regex" && input.query.length > MAX_REGEX_LENGTH) {
    throw new Error(`regex is limited to ${MAX_REGEX_LENGTH} characters`);
  }

  const queryHash = computeSearchQueryHash(input, identity);
  const offset = decodeSearchCursor(input.cursor, queryHash);
  throwIfAborted(context.signal);
  const family =
    input.excludeFamily && currentSessionID ? familySessions(store, currentSessionID) : undefined;
  const filters = buildFilters(input, {
    scope,
    project,
    sessionID,
    currentSessionID,
    family,
    excludeCurrent: input.excludeCurrentSession ?? (scope === "project" || scope === "global"),
  });
  const fetchLimit =
    group === "record"
      ? Math.min(MAX_FETCH_HARD, Math.max(MAX_FETCH, offset + limit + 1))
      : MAX_GROUP_FETCH;
  const queried = queryRows(store, input, filters, fetchLimit, match, context.signal);
  const ranked = rankRows(queried.rows, input);
  const grouped = groupHits(ranked, group);
  const results = grouped.slice(offset, offset + limit);
  const hasMore = grouped.length > offset + limit;
  const searched = {
    turns: queried.rows.filter((row) => row.layer === "turn").length,
    docs: queried.rows.filter((row) => row.layer === "doc").length,
    sessions: new Set(
      queried.rows
        .map((row) => row.sessionID)
        .filter((id): id is string => typeof id === "string" && id !== ""),
    ).size,
  };
  const skipped = parseSkipped(store.getMeta("last_scan_skipped"));
  const coverage = makeCoverage({
    index: context.index,
    searched,
    skipped,
    ...(!store.fts5 ? { degraded: "fts5-unavailable" } : {}),
    ...(queried.capped ? { capped: true } : {}),
  });

  return {
    results,
    coverage,
    ...(hasMore ? { nextCursor: encodeCursor({ offset: offset + limit, queryHash }) } : {}),
  };
}

interface FilterOptions {
  scope: "project" | "global" | "session";
  project?: string;
  sessionID?: string;
  currentSessionID?: string;
  family?: Set<string>;
  excludeCurrent: boolean;
}

function buildFilters(input: SearchInput, options: FilterOptions): Filters {
  const where: string[] = [];
  const params: SqlValue[] = [];

  if (input.layer === "turns") where.push("r.layer = 'turn'");
  if (input.layer === "docs") where.push("r.layer = 'doc'");
  if (input.harness && input.harness !== "all") {
    where.push("r.harness = ?");
    params.push(input.harness);
  }
  if (options.scope === "project" && options.project) {
    where.push("(r.project = ? OR r.project LIKE ? ESCAPE '\\')");
    params.push(options.project, `${escapeLike(options.project)}/%`);
  }
  if (options.scope === "session" && options.sessionID) {
    where.push("r.session_id = ?");
    params.push(options.sessionID);
  }
  if (input.directory) {
    const directory = normalizeProject(input.directory);
    where.push("(r.directory = ? OR r.project = ? OR r.project LIKE ? ESCAPE '\\')");
    params.push(directory, directory, `${escapeLike(directory)}/%`);
  }
  if (input.sessions && input.sessions.length > 0) {
    const sessions = input.sessions.map((id) => normalizeSessionId(id)).filter(isString);
    if (sessions.length > 0) {
      where.push(`r.session_id IN (${sessions.map(() => "?").join(", ")})`);
      params.push(...sessions);
    }
  }
  if (input.since) {
    where.push("r.updated_ms >= ?");
    params.push(parseTimeBound(input.since));
  }
  if (input.until) {
    where.push("r.updated_ms <= ?");
    params.push(parseTimeBound(input.until));
  }
  if (input.role && input.role !== "all") {
    where.push("r.role = ?");
    params.push(input.role);
  }
  if (input.type && input.type !== "all") {
    if (input.type === "memory") {
      where.push("r.layer = 'doc'");
    } else if (input.type === "tool") {
      where.push("r.kind IN ('tool', 'tool-output')");
    } else {
      where.push("r.kind = ?");
      params.push(input.type);
    }
  }
  if (input.toolName) {
    where.push("r.tool_name = ?");
    params.push(input.toolName);
  }
  if (options.excludeCurrent && options.currentSessionID) {
    where.push("(r.layer = 'doc' OR r.session_id != ?)");
    params.push(options.currentSessionID);
  }
  if (options.family && options.family.size > 0) {
    const values = [...options.family];
    where.push(`(r.layer = 'doc' OR r.session_id NOT IN (${values.map(() => "?").join(", ")}))`);
    params.push(...values);
  }

  return { where, params };
}

interface QueryResult {
  rows: RankRow[];
  capped: boolean;
}

function queryRows(
  store: Store,
  input: SearchInput,
  filters: Filters,
  fetchLimit: number,
  match: "smart" | "literal" | "regex",
  signal?: AbortSignal,
): QueryResult {
  const where = filters.where.length > 0 ? ` AND ${filters.where.join(" AND ")}` : "";
  const query = input.query.trim();

  if (match === "regex") {
    const regex = new RegExp(query, "i");
    const sql = `WITH records AS (${RECORDS_CTE})
      SELECT r.* FROM records r WHERE 1 = 1${where}
      ORDER BY r.updated_ms DESC, r.id ASC LIMIT ?`;
    const candidateLimit = Math.max(MAX_REGEX_CANDIDATES, fetchLimit);
    const rows = store.db
      .all<Record<string, unknown>>(sql, [...filters.params, candidateLimit])
      .map(mapRow);
    const started = Date.now();
    const filtered: RankRow[] = [];
    let capped = rows.length >= candidateLimit;
    for (const row of rows) {
      if (signal?.aborted || Date.now() - started > MAX_REGEX_MS) {
        capped = true;
        break;
      }
      if (regex.test(recordText(row).slice(0, MAX_REGEX_TEXT))) filtered.push(row);
    }
    return { rows: filtered.slice(0, fetchLimit), capped };
  }

  const literal = match === "literal" || !store.fts5 || query === "";
  if (literal) {
    const textFilter =
      query === ""
        ? ""
        : ` AND ((r.layer = 'turn' AND instr(lower(r.body_text), lower(?)) > 0)
            OR (r.layer = 'doc' AND instr(lower(coalesce(r.doc_title, '') || ' ' || coalesce(r.doc_description, '') || ' ' || r.body_text), lower(?)) > 0))`;
    const sql = `WITH records AS (${RECORDS_CTE})
      SELECT r.* FROM records r WHERE 1 = 1${where}${textFilter}
      ORDER BY r.updated_ms DESC, r.id ASC LIMIT ?`;
    const params: SqlValue[] = [...filters.params];
    if (query !== "") params.push(query, query);
    params.push(fetchLimit);
    const rows = store.db.all<Record<string, unknown>>(sql, params).map(mapRow);
    return { rows, capped: rows.length >= fetchLimit };
  }

  const ftsQuery = buildFtsQuery(query, "smart");
  const sql = `WITH records AS (${RECORDS_CTE})
    SELECT r.*, bm25(search_fts, 0, 0, 0, 0, 5.0, 1.0, 2.0) AS score,
      snippet(search_fts, -1, '[', ']', '...', 32) AS snippet
    FROM search_fts
    JOIN records r ON r.id = search_fts.record_id
    WHERE search_fts MATCH ?${where}
    ORDER BY score ASC, r.updated_ms DESC, r.id ASC
    LIMIT ?`;
  const rows = store.db
    .all<Record<string, unknown>>(sql, [ftsQuery, ...filters.params, fetchLimit])
    .map(mapRow);
  return { rows, capped: rows.length >= fetchLimit };
}

function mapRow(row: Record<string, unknown>): RankRow {
  return {
    id: String(row.id ?? ""),
    layer: (row.layer === "doc" ? "doc" : "turn") as SearchLayer,
    harness: String(row.harness ?? ""),
    kind: String(row.kind ?? ""),
    ...(typeof row.role === "string" ? { role: row.role } : {}),
    ...(typeof row.tool_name === "string" ? { toolName: row.tool_name } : {}),
    ...(typeof row.project === "string" ? { project: row.project } : {}),
    ...(typeof row.directory === "string" ? { directory: row.directory } : {}),
    ...(typeof row.session_id === "string" ? { sessionID: row.session_id } : {}),
    ...(typeof row.updated_ms === "number" ? { updatedAt: row.updated_ms } : {}),
    score: typeof row.score === "number" ? row.score : 0,
    ...(typeof row.snippet === "string" ? { snippet: row.snippet } : {}),
    bodyText: String(row.body_text ?? ""),
    ...(typeof row.doc_title === "string" ? { docTitle: row.doc_title } : {}),
    ...(typeof row.doc_description === "string" ? { docDescription: row.doc_description } : {}),
    ...(typeof row.source_path === "string" ? { sourcePath: row.source_path } : {}),
    ...(typeof row.source_line === "number" ? { sourceLine: row.source_line } : {}),
    ...(typeof row.source_id === "string" ? { sourceID: row.source_id } : {}),
    ...(typeof row.session_title === "string" ? { sessionTitle: row.session_title } : {}),
    ...(typeof row.parent_id === "string" ? { parentID: row.parent_id } : {}),
    ...(typeof row.citation === "string" ? { citation: parseCitation(row.citation) } : {}),
  };
}

function recordText(row: RankRow): string {
  return row.layer === "doc"
    ? [row.docTitle, row.docDescription, row.bodyText].filter(Boolean).join(" ")
    : row.bodyText;
}

function buildFtsQuery(query: string, mode: "smart" | "literal"): string {
  if (mode === "literal") return quoteFts(query);
  let tokens: string[] = query.match(/\p{L}[\p{L}\p{N}_-]*/gu) ?? [];
  if (tokens.length > 3) {
    tokens = tokens.filter((token) => !STOP_WORDS.has(token.toLowerCase()));
  }
  if (tokens.length === 0) return quoteFts(query);
  return tokens
    .map((token, index) => {
      const quoted = quoteFts(token);
      return index === tokens.length - 1 ? `${quoted}*` : quoted;
    })
    .join(" AND ");
}

function quoteFts(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function familySessions(store: Store, current: string): Set<string> {
  const rows = store.db.all<{ id: string; parent_id: string | null }>(
    "SELECT id, parent_id FROM sessions",
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const family = new Set<string>([current]);
  const currentRow = byId.get(current);
  const parentId = currentRow?.parent_id ?? null;
  if (parentId) {
    family.add(parentId);
    for (const row of rows) {
      if (row.parent_id === parentId) family.add(row.id);
    }
  }
  const addChildren = (id: string) => {
    for (const row of rows) {
      if (row.parent_id === id && !family.has(row.id)) {
        family.add(row.id);
        addChildren(row.id);
      }
    }
  };
  for (const id of [...family]) addChildren(id);
  return family;
}

function parseSkipped(value: string | undefined): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        const record = item as Record<string, unknown>;
        const path = typeof record.path === "string" ? record.path : "unknown";
        const reason = typeof record.reason === "string" ? record.reason : "skipped";
        return `${path} (${reason})`;
      }
      return String(item);
    });
  } catch {
    return [];
  }
}

function parseCitation(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

interface Cursor {
  offset: number;
  queryHash: string;
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}

function isString(value: string | undefined): value is string {
  return typeof value === "string" && value !== "";
}
