import { snippet as makeTextSnippet } from "../bounded";
import { boundCitation } from "../json";
import type { SearchGroup, SearchHit, SearchInput, SearchLayer } from "./results";

/** A joined turn/doc row returned by the query layer. */
export interface RankRow {
  id: string;
  layer: SearchLayer;
  harness: string;
  kind: string;
  role?: string;
  toolName?: string;
  project?: string;
  directory?: string;
  sessionID?: string;
  updatedAt?: number;
  score: number;
  snippet?: string;
  bodyText: string;
  docTitle?: string;
  docDescription?: string;
  sourcePath?: string;
  sourceLine?: number;
  sourceID?: string;
  sessionTitle?: string;
  parentID?: string;
  citation?: Record<string, unknown>;
}

/** Applies lexical boosts and converts joined rows into search hits. */
export function rankRows(rows: RankRow[], input: SearchInput): SearchHit[] {
  const query = input.query.trim();
  const queryLower = query.toLowerCase();
  const width = input.width ?? 200;

  const hits = rows.map((row) => {
    const searchable = [
      row.docTitle,
      row.docDescription,
      row.sessionTitle,
      row.bodyText,
      row.toolName,
    ]
      .filter((value): value is string => typeof value === "string" && value !== "")
      .join(" ")
      .toLowerCase();

    let score = row.score === 0 ? 0 : -row.score;
    if (queryLower !== "" && searchable.includes(queryLower)) score += 3;
    if (/\b(error|exception|econn|etimedout|stack trace)\b/i.test(row.bodyText)) score += 1.5;
    if (row.role === "user") score += 1;
    if (row.kind === "tool-output") score -= 0.5;
    if (
      row.toolName === "read" ||
      row.toolName === "glob" ||
      row.toolName === "grep" ||
      searchable.includes("skill.md")
    ) {
      score -= 1;
    }

    const rawSnippet =
      row.snippet && row.snippet.trim() !== ""
        ? row.snippet
        : makeTextSnippet(
            row.layer === "doc"
              ? [row.docTitle, row.docDescription, row.bodyText].filter(Boolean).join(" ")
              : row.bodyText,
            query,
            width,
          );
    const snippet =
      rawSnippet.length <= width ? rawSnippet : makeTextSnippet(rawSnippet, query, width);

    return {
      id: row.id,
      layer: row.layer,
      harness: row.harness,
      kind: row.kind,
      ...(row.layer === "doc" && row.docTitle ? { title: row.docTitle } : {}),
      ...(row.sessionTitle ? { sessionTitle: row.sessionTitle } : {}),
      ...(row.role ? { role: row.role } : {}),
      ...(row.toolName ? { toolName: row.toolName } : {}),
      ...(row.project ? { project: row.project } : {}),
      ...(row.directory ? { directory: row.directory } : {}),
      ...(row.sessionID ? { sessionID: row.sessionID } : {}),
      ...(row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}),
      score,
      snippet,
      source: {
        ...(row.sourcePath ? { path: row.sourcePath } : {}),
        ...(row.sourceLine !== undefined ? { line: row.sourceLine } : {}),
        ...(row.sessionID ? { sessionID: row.sessionID } : {}),
        ...(row.sourceID ? { sourceID: row.sourceID } : {}),
      },
      ...(row.citation ? { citation: boundCitation(row.citation) } : {}),
    } satisfies SearchHit;
  });

  return hits.sort(
    (left, right) =>
      right.score - left.score ||
      (right.updatedAt ?? 0) - (left.updatedAt ?? 0) ||
      left.id.localeCompare(right.id),
  );
}

/** Collapses ranked hits by session or project while keeping the top snippets. */
export function groupHits(hits: SearchHit[], group: SearchGroup): SearchHit[] {
  if (group === "record") return hits;

  const groups = new Map<string, SearchHit[]>();
  for (const hit of hits) {
    const key = group === "session" ? (hit.sessionID ?? hit.id) : (hit.project ?? hit.id);
    const bucket = groups.get(key);
    if (bucket) bucket.push(hit);
    else groups.set(key, [hit]);
  }

  const results: SearchHit[] = [];
  for (const bucket of groups.values()) {
    const top = bucket[0];
    if (!top) continue;
    results.push({
      ...top,
      hitCount: bucket.length,
      snippets: [...new Set(bucket.slice(0, 3).map((hit) => hit.snippet))],
    });
  }

  return results.sort(
    (left, right) =>
      right.score - left.score ||
      (right.hitCount ?? 0) - (left.hitCount ?? 0) ||
      left.id.localeCompare(right.id),
  );
}
