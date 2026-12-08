import type { DocRow, EvidenceRow, SessionRow, SourceCheckpoint, TurnRow } from "../index/store";

export type { DocRow, EvidenceRow, SessionRow, SourceCheckpoint, TurnRow };

/** Harness that produced a source or record. `shared` covers instruction files. */
export type Harness = "opencode" | "claude" | "codex" | "shared";

/** Source family understood by the index writer. */
export type SourceKind =
  | "opencode-db"
  | "claude-jsonl"
  | "claude-memory"
  | "codex-jsonl"
  | "codex-sqlite"
  | "codex-memory"
  | "instructions";

/** Why discovery excluded a candidate path. */
export type SkipReason = "symlink" | "unreadable" | "too-large" | "too-many" | "unsupported";

/** A candidate path that discovery could not index. */
export interface SkippedSource {
  path: string;
  reason: SkipReason;
}

/** What one adapter found: parseable sources and explicitly skipped candidates. */
export interface Discovery {
  sources: SourceRef[];
  skipped: SkippedSource[];
}

/** One discovered file or database that an adapter can parse. */
export interface SourceRef {
  id: string;
  harness: Harness;
  kind: SourceKind;
  path: string;
  mtimeMs: number;
  size: number;
  checkpoint: SourceCheckpoint;
}

/** Everything one parse batch contributes to the store. */
export interface ParseBatch {
  sourceId: string;
  sessions: SessionRow[];
  turns: TurnRow[];
  docs: DocRow[];
  evidence: EvidenceRow[];
  checkpoint: SourceCheckpoint;
  stats: Record<string, number>;
}

/** A read-only adapter over one family of source files. */
export interface Adapter {
  readonly id: string;
  discover(): Promise<Discovery>;
  parse(source: SourceRef, signal?: AbortSignal): AsyncGenerator<ParseBatch>;
}
