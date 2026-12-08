import { basename } from "node:path";
import type { EvidenceRow, Store } from "../index/store";
import { parseCitation, parseJson } from "../json";

/** How a provenance pointer resolved against the cold index. */
export type EvidenceStatus = "indexed" | "session-indexed" | "not-indexed" | "unresolved";

/** One clickable provenance pointer for a memory document. */
export interface EvidenceHit {
  harness: string;
  sessionID?: string;
  turnID?: string;
  sourcePath?: string;
  line?: number;
  label: string;
  status: EvidenceStatus;
}

/** Evidence resolution for one document. */
export interface ResolvedEvidence {
  evidence: EvidenceHit[];
  evidenceStatus: "available" | "partial" | "none";
  related?: { id: string; title: string }[];
}

interface DocEvidenceTarget {
  id: string;
  harness: string;
  kind: string;
  source_path: string;
  source_line: number | null;
  body: string;
  citation: string;
}

interface TurnCitationRow {
  id: string;
  session_id: string;
  citation: string;
}

/**
 * Resolves a document's stored evidence pointers and adds reverse citations from
 * Codex turns whose `memoryCitation` overlaps the document's line range.
 */
export function resolveEvidence(store: Store, docId: string): ResolvedEvidence {
  const doc = store.db.get<DocEvidenceTarget>(
    `SELECT id, harness, kind, source_path, source_line, body, citation
     FROM docs WHERE id = ?`,
    [docId],
  );
  if (!doc) return { evidence: [], evidenceStatus: "none" };

  const evidence = resolveRows(store, store.getEvidence(docId));
  const reverse = reverseMemoryCitations(store, doc);
  const merged = dedupeEvidence([...evidence, ...reverse]);
  const evidenceStatus =
    merged.length === 0
      ? "none"
      : merged.every((hit) => hit.status === "indexed" || hit.status === "session-indexed")
        ? "available"
        : "partial";

  return {
    evidence: merged,
    evidenceStatus,
    ...(doc.kind === "memory-index" ? { related: relatedPages(store, doc.citation) } : {}),
  };
}

function resolveRows(store: Store, rows: EvidenceRow[]): EvidenceHit[] {
  if (rows.length === 0) return [];
  const turnIds = [...new Set(rows.map((row) => row.turnId).filter(isPresent))];
  const sessionIds = [...new Set(rows.map((row) => row.sessionId).filter(isPresent))];
  const turns = turnIds.length
    ? store.db.all<{ id: string; session_id: string }>(
        `SELECT id, session_id FROM turns WHERE id IN (${turnIds.map(() => "?").join(", ")})`,
        turnIds,
      )
    : [];
  const sessions = sessionIds.length
    ? store.db.all<{ id: string }>(
        `SELECT id FROM sessions WHERE id IN (${sessionIds.map(() => "?").join(", ")})`,
        sessionIds,
      )
    : [];
  const turnMap = new Map(turns.map((turn) => [turn.id, turn]));
  const sessionSet = new Set(sessions.map((session) => session.id));

  return rows.map((row) => {
    const base = {
      harness: row.harness,
      label: row.label,
      ...(row.sessionId ? { sessionID: row.sessionId } : {}),
      ...(row.turnId ? { turnID: row.turnId } : {}),
      ...(row.sourcePath ? { sourcePath: row.sourcePath } : {}),
      ...(row.line !== null && row.line !== undefined ? { line: row.line } : {}),
    };
    if (row.turnId) {
      const turn = turnMap.get(row.turnId);
      if (turn) return { ...base, sessionID: turn.session_id, status: "indexed" };
    }
    if (row.sessionId) {
      return sessionSet.has(row.sessionId)
        ? { ...base, status: "session-indexed" }
        : { ...base, status: "not-indexed" };
    }
    return { ...base, status: row.turnId ? "not-indexed" : "unresolved" };
  });
}

function isPresent(value: string | null | undefined): value is string {
  return typeof value === "string" && value !== "";
}

function reverseMemoryCitations(store: Store, doc: DocEvidenceTarget): EvidenceHit[] {
  if (!doc.source_path) return [];
  const sourceName = basename(doc.source_path);
  const start = doc.source_line ?? 1;
  const end = start + Math.max(0, doc.body.split("\n").length - 1);
  const rows = store.db.all<TurnCitationRow>(
    `SELECT id, session_id, citation FROM turns
     WHERE harness = 'codex' AND instr(citation, 'memoryCitation') > 0
       AND instr(lower(citation), lower(?)) > 0
     ORDER BY time_ms DESC, id ASC`,
    [sourceName],
  );

  const hits: EvidenceHit[] = [];
  for (const row of rows) {
    const citation = parseCitation(row.citation);
    const entries = memoryCitationEntries(citation?.memoryCitation);
    for (const entry of entries) {
      const path = typeof entry.path === "string" ? entry.path : undefined;
      if (!path || basename(path).toLowerCase() !== sourceName.toLowerCase()) continue;
      const range = entryRange(entry);
      if (!range) continue;
      if (range.start > end || range.end < start) continue;
      hits.push({
        harness: "codex",
        sessionID: row.session_id,
        turnID: row.id,
        sourcePath: path,
        line: range.start,
        label: "memory citation",
        status: "indexed",
      });
    }
  }
  return hits;
}

function memoryCitationEntries(value: unknown): Record<string, unknown>[] {
  const citation = value !== null && typeof value === "object" ? value : undefined;
  const entries = Array.isArray(citation)
    ? citation
    : (citation as { entries?: unknown } | undefined)?.entries;
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (entry): entry is Record<string, unknown> =>
      entry !== null && typeof entry === "object" && !Array.isArray(entry),
  );
}

function entryRange(entry: Record<string, unknown>): { start: number; end: number } | undefined {
  const start = numberValue(entry.line_start ?? entry.start_line ?? entry.line);
  const end = numberValue(entry.line_end ?? entry.end_line) ?? start;
  if (start === undefined || end === undefined) return undefined;
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Math.floor(Number(value));
  }
  return undefined;
}

function dedupeEvidence(rows: EvidenceHit[]): EvidenceHit[] {
  const seen = new Set<string>();
  const unique: EvidenceHit[] = [];
  for (const row of rows) {
    const key = [
      row.harness,
      row.sessionID ?? "",
      row.turnID ?? "",
      row.sourcePath ?? "",
      row.line ?? "",
      row.label,
      row.status,
    ].join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  return unique;
}

function relatedPages(store: Store, citation: string): { id: string; title: string }[] {
  const parsed = parseJson<Record<string, unknown>>(citation, {});
  const pageIDs = Array.isArray(parsed.pageIDs)
    ? parsed.pageIDs.filter((id): id is string => typeof id === "string" && id !== "")
    : [];
  if (pageIDs.length === 0) return [];
  const rows = store.db.all<{ id: string; title: string }>(
    `SELECT id, title FROM docs WHERE id IN (${pageIDs.map(() => "?").join(", ")})`,
    pageIDs,
  );
  const byId = new Map(rows.map((row) => [row.id, row.title]));
  return pageIDs.filter((id) => byId.has(id)).map((id) => ({ id, title: byId.get(id) ?? "" }));
}
