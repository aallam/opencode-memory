import type { SourceRef } from "../adapters/types";
import { openSqliteReadOnly, type SqliteDb } from "../runtime/sqlite";

/** Best-effort progress derived by comparing discovery with stored checkpoints. */
export interface CliProgress {
  approximate: true;
  sourcesDiscovered: number;
  filesDiscovered: number;
  filesIndexed: number;
  filesPending: number;
  filePercent: number | null;
  databases: number;
  erroredSources: number;
  skipped: number;
}

/** A discovery result reduced to the fields progress needs. */
export interface ProgressDiscovery {
  sources: { source: SourceRef }[];
  skipped: unknown[];
}

/** Status of the derived index as read from the database. */
export interface CliStatus {
  storePath: string;
  schemaVersion: number;
  fts5: boolean;
  lastScanAt?: number;
  skipped?: number;
  writerLease?: {
    owner: string;
    pid: number;
    expiresAt: number;
    active: boolean;
  };
  counts: {
    sources: number;
    turns: number;
    docs: number;
    evidence: number;
    sessions: number;
  };
  progress?: CliProgress;
  progressError?: string;
  errors: { id: string; error: string }[];
}

/** Reads index status. Discovery is optional and only used for progress. */
export async function collectStatus(
  storePath: string,
  options: { progress?: boolean; discovery?: () => Promise<ProgressDiscovery> } = {},
): Promise<CliStatus> {
  const opened = await openSqliteReadOnly(storePath);
  if (!opened.ok) throw new Error(opened.reason);

  try {
    const version = opened.db.get<{ user_version: number }>("PRAGMA user_version");
    const counts = opened.db.get<{
      sources: number;
      turns: number;
      docs: number;
      evidence: number;
      sessions: number;
    }>(
      `SELECT
        (SELECT count(*) FROM sources) AS sources,
        (SELECT count(*) FROM turns) AS turns,
        (SELECT count(*) FROM docs) AS docs,
        (SELECT count(*) FROM doc_evidence) AS evidence,
        (SELECT count(*) FROM sessions) AS sessions`,
    );
    const meta = new Map(
      opened.db
        .all<{ key: string; value: string }>("SELECT key, value FROM meta")
        .map((row) => [row.key, row.value]),
    );
    const lease = opened.db.get<{ owner: string; pid: number; expires_ms: number }>(
      "SELECT owner, pid, expires_ms FROM writer_lease WHERE id = 1",
    );
    const skippedMeta = parseSkipped(meta.get("last_scan_skipped"));
    const errors = opened.db.all<{ id: string; error: string }>(
      "SELECT id, error FROM sources WHERE error IS NOT NULL ORDER BY id",
    );
    const status: CliStatus = {
      storePath,
      schemaVersion: Number(version?.user_version ?? 0),
      fts5:
        opened.db.get("SELECT 1 AS present FROM sqlite_master WHERE name = 'search_fts'") !==
        undefined,
      ...(numeric(meta.get("last_scan_at")) !== undefined
        ? { lastScanAt: numeric(meta.get("last_scan_at")) }
        : {}),
      skipped: skippedMeta,
      ...(lease
        ? {
            writerLease: {
              owner: lease.owner,
              pid: lease.pid,
              expiresAt: lease.expires_ms,
              active: lease.expires_ms > Date.now(),
            },
          }
        : {}),
      counts: counts ?? { sources: 0, turns: 0, docs: 0, evidence: 0, sessions: 0 },
      errors,
    };

    if (options.progress && options.discovery) {
      try {
        status.progress = await computeProgress(opened.db, options.discovery);
        status.skipped = status.progress.skipped;
      } catch (error) {
        status.progressError = error instanceof Error ? error.message : String(error);
      }
    }
    return status;
  } finally {
    opened.db.close();
  }
}

async function computeProgress(
  db: SqliteDb,
  discovery: () => Promise<ProgressDiscovery>,
): Promise<CliProgress> {
  const discovered = await discovery();
  const stored = new Map(
    db
      .all<{
        id: string;
        size: number | null;
        mtime_ms: number | null;
        byte_offset: number | null;
        error: string | null;
      }>("SELECT id, size, mtime_ms, byte_offset, error FROM sources")
      .map((row) => [row.id, row]),
  );

  let filesDiscovered = 0;
  let filesIndexed = 0;
  let databases = 0;
  let erroredSources = 0;
  for (const entry of discovered.sources) {
    const source = entry.source;
    const row = stored.get(source.id);
    if (row?.error) erroredSources += 1;

    if (source.kind === "opencode-db" || source.kind === "codex-sqlite") {
      databases += 1;
      continue;
    }

    filesDiscovered += 1;
    if (!row || row.error) continue;
    if (row.size !== source.size || row.mtime_ms !== source.mtimeMs) continue;
    if (source.size > 0 && (row.byte_offset ?? 0) < source.size) continue;
    filesIndexed += 1;
  }

  return {
    approximate: true,
    sourcesDiscovered: discovered.sources.length,
    filesDiscovered,
    filesIndexed,
    filesPending: filesDiscovered - filesIndexed,
    filePercent: filesDiscovered > 0 ? percent(filesIndexed, filesDiscovered) : null,
    databases,
    erroredSources,
    skipped: discovered.skipped.length,
  };
}

/** Formats status for terminals. */
export function formatStatus(status: CliStatus): string {
  const lines = [
    `Store: ${status.storePath}`,
    `Schema: ${status.schemaVersion} (FTS5: ${status.fts5 ? "yes" : "no"})`,
    `Last scan: ${status.lastScanAt ? new Date(status.lastScanAt).toISOString() : "never"}`,
  ];
  if (status.writerLease) {
    lines.push(
      `Writer lease: ${status.writerLease.active ? "active" : "inactive"} ` +
        `(owner ${status.writerLease.owner}, pid ${status.writerLease.pid}, ` +
        `expires ${new Date(status.writerLease.expiresAt).toISOString()})`,
    );
  } else {
    lines.push("Writer lease: none");
  }
  lines.push(
    `Counts: ${status.counts.turns} turns, ${status.counts.docs} docs, ` +
      `${status.counts.evidence} evidence, ${status.counts.sessions} sessions, ` +
      `${status.counts.sources} sources`,
  );
  if (status.progress) {
    const progress = status.progress;
    if (progress.filePercent === null) {
      lines.push(`Progress: n/a (no file sources), ${progress.databases} databases tracked`);
    } else {
      lines.push(
        `Progress: ~${progress.filePercent}% files ` +
          `(${progress.filesIndexed}/${progress.filesDiscovered}), ` +
          `${progress.databases} databases tracked`,
      );
    }
    if (progress.filesPending > 0) lines.push(`Pending file sources: ${progress.filesPending}`);
    if (progress.erroredSources > 0) {
      lines.push(`Errored sources: ${progress.erroredSources}`);
    }
  } else if (status.progressError) {
    lines.push(`Progress: unavailable (${status.progressError})`);
  }
  if (status.skipped !== undefined) lines.push(`Skipped sources: ${status.skipped}`);
  if (status.errors.length > 0) {
    lines.push(`Source errors: ${status.errors.length}`);
    for (const error of status.errors.slice(0, 10)) {
      lines.push(`  ${error.id}: ${error.error}`);
    }
  }
  return lines.join("\n");
}

function parseSkipped(value: string | undefined): number {
  if (!value) return 0;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

function percent(value: number, total: number): number {
  return total > 0 ? Math.round((value / total) * 1000) / 10 : 0;
}

function numeric(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
