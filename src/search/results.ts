import type { Harness } from "../adapters/types";

/** Which record family a search result came from. */
export type SearchLayer = "turn" | "doc";

/** How results are collapsed. */
export type SearchGroup = "record" | "session" | "project";

/** Lexical matching mode. */
export type SearchMatch = "smart" | "literal" | "regex";

/** Validated arguments for a search. */
export interface SearchInput {
  query: string;
  layer?: "turns" | "docs" | "all";
  harness?: Harness | "all";
  scope?: "project" | "global" | "session";
  project?: string;
  directory?: string;
  sessionID?: string;
  match?: SearchMatch;
  group?: SearchGroup;
  type?: string;
  role?: string;
  toolName?: string;
  since?: string;
  until?: string;
  limit?: number;
  cursor?: string;
  excludeCurrentSession?: boolean;
  excludeFamily?: boolean;
  deep?: boolean;
  sessions?: string[];
  width?: number;
}

/** Ambient state supplied by the plugin when a search runs. */
export interface SearchContext {
  sessionID?: string;
  project?: string;
  directory?: string;
  global?: boolean;
  index?: { ready?: boolean; indexing?: boolean };
  signal?: AbortSignal;
}

/** Resolved search identity used by the cursor and by callers that page results. */
export interface SearchIdentity {
  scope: "project" | "global" | "session";
  match: SearchMatch;
  group: SearchGroup;
  project?: string;
  currentSessionID?: string;
  sessionID?: string;
}

/** Where a result can be read from. */
export interface SearchSource {
  path?: string;
  line?: number;
  sessionID?: string;
  sourceID?: string;
}

/** One search hit. */
export interface SearchHit {
  id: string;
  layer: SearchLayer;
  harness: string;
  kind: string;
  title?: string;
  sessionTitle?: string;
  role?: string;
  toolName?: string;
  project?: string;
  directory?: string;
  sessionID?: string;
  updatedAt?: number;
  score: number;
  snippet: string;
  snippets?: string[];
  hitCount?: number;
  source: SearchSource;
  citation?: Record<string, unknown>;
}

/** What the search read and what it could not read. */
export interface SearchCoverage {
  index: { ready: boolean; indexing: boolean };
  searched: { turns: number; docs: number; sessions: number };
  skipped: string[];
  degraded?: string;
  capped?: boolean;
}

/** Search response with an optional cursor for the next page. */
export interface SearchResponse {
  results: SearchHit[];
  coverage: SearchCoverage;
  nextCursor?: string;
}

/** Builds a complete coverage object from partial counts. */
export function makeCoverage(
  input: {
    index?: { ready?: boolean; indexing?: boolean };
    searched?: { turns?: number; docs?: number; sessions?: number };
    skipped?: string[];
    degraded?: string;
    capped?: boolean;
  } = {},
): SearchCoverage {
  return {
    index: {
      ready: input.index?.ready ?? true,
      indexing: input.index?.indexing ?? false,
    },
    searched: {
      turns: input.searched?.turns ?? 0,
      docs: input.searched?.docs ?? 0,
      sessions: input.searched?.sessions ?? 0,
    },
    skipped: input.skipped ?? [],
    ...(input.degraded ? { degraded: input.degraded } : {}),
    ...(input.capped ? { capped: true } : {}),
  };
}
