import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { SqliteDb } from "../runtime/sqlite";
import { hasFts5, isBusyError, openSqlite } from "../runtime/sqlite";
import { FTS_TABLE, migrate, SCHEMA_VERSION } from "./schema";

/** Resume position for an incrementally parsed source. */
export interface SourceCheckpoint {
  byteOffset?: number;
  lineOffset?: number;
  lastSeq?: number;
  lastSeqBySession?: Record<string, number>;
  maxArchivedAt?: number;
  maxGeneratedAt?: number;
  maxTimeUpdated?: number;
}

/** One discovered source file or database. */
export interface SourceRow {
  id: string;
  harness: string;
  kind: string;
  path: string;
  mtimeMs?: number | null;
  size?: number | null;
  byteOffset?: number | null;
  lineOffset?: number | null;
  checkpoint?: SourceCheckpoint;
  lastIndexedMs?: number | null;
  error?: string | null;
  stats?: Record<string, number>;
}

/** One conversation session across harnesses. */
export interface SessionRow {
  id: string;
  sourceId: string;
  harness: string;
  externalId: string;
  parentId?: string | null;
  project?: string | null;
  directory?: string | null;
  title?: string | null;
  createdMs?: number | null;
  updatedMs?: number | null;
  turnCount?: number | null;
  metadata?: Record<string, unknown>;
}

/** One searchable message, reasoning block, or tool event. */
export interface TurnRow {
  id: string;
  sourceId: string;
  sessionId: string;
  harness: string;
  seq: number;
  role: string;
  kind: string;
  toolName?: string | null;
  timeMs?: number | null;
  text: string;
  project?: string | null;
  directory?: string | null;
  citation?: Record<string, unknown>;
  hash: string;
}

/** One curated memory document or instruction file. */
export interface DocRow {
  id: string;
  sourceId: string;
  harness: string;
  kind: string;
  title: string;
  description?: string | null;
  body: string;
  project?: string | null;
  sourcePath: string;
  sourceLine?: number | null;
  updatedMs?: number | null;
  citation?: Record<string, unknown>;
  hash: string;
}

/** One provenance pointer from a memory document to a session or turn. */
export interface EvidenceRow {
  id: string;
  docId: string;
  sourceId: string;
  harness: string;
  sessionId?: string | null;
  turnId?: string | null;
  sourcePath?: string | null;
  line?: number | null;
  label: string;
}

/** Durable derived index used by the adapters, writer, and search layer. */
export interface Store {
  readonly path: string;
  readonly schemaVersion: number;
  readonly fts5: boolean;
  readonly db: SqliteDb;
  transaction<T>(fn: () => T): T;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  listSources(): SourceRow[];
  upsertSource(row: SourceRow): void;
  setSourceError(id: string, error: string | null): void;
  deleteSource(id: string): void;
  updateSourceCheckpoint(
    id: string,
    checkpoint: SourceCheckpoint,
    stats: Record<string, number>,
  ): void;
  deleteSourceRecords(id: string): void;
  upsertSession(row: SessionRow): void;
  upsertTurns(rows: TurnRow[]): void;
  upsertDocs(rows: DocRow[]): void;
  upsertEvidence(rows: EvidenceRow[]): void;
  getEvidence(docId: string): EvidenceRow[];
  deleteEvidenceForDoc(docId: string): void;
  deleteEvidenceForSource(sourceId: string): void;
  acquireWriterLease(owner: string, ttlMs: number): boolean;
  renewWriterLease(owner: string, ttlMs: number): boolean;
  releaseWriterLease(owner: string): void;
  close(): void;
}

/** Result of opening the derived store. */
export type OpenStoreResult = { ok: true; store: Store } | { ok: false; reason: string };

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function json(value: unknown): string {
  return JSON.stringify(value ?? {});
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

interface SourceDbRow {
  id: string;
  harness: string;
  kind: string;
  path: string;
  mtime_ms: number | null;
  size: number | null;
  byte_offset: number | null;
  line_offset: number | null;
  checkpoint: string;
  last_indexed_ms: number | null;
  error: string | null;
  stats: string;
}

function insertTurn(db: SqliteDb, fts5: boolean, row: TurnRow): void {
  db.run(
    `INSERT INTO turns (
      id, source_id, session_id, harness, seq, role, kind, tool_name, time_ms, text,
      project, directory, citation, hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source_id = excluded.source_id,
      session_id = excluded.session_id,
      harness = excluded.harness,
      seq = excluded.seq,
      role = excluded.role,
      kind = excluded.kind,
      tool_name = excluded.tool_name,
      time_ms = excluded.time_ms,
      text = excluded.text,
      project = excluded.project,
      directory = excluded.directory,
      citation = excluded.citation,
      hash = excluded.hash`,
    [
      row.id,
      row.sourceId,
      row.sessionId,
      row.harness,
      row.seq,
      row.role,
      row.kind,
      row.toolName ?? null,
      row.timeMs ?? null,
      row.text,
      row.project ?? null,
      row.directory ?? null,
      json(row.citation),
      row.hash,
    ],
  );

  if (fts5) {
    db.run("DELETE FROM search_fts WHERE record_id = ?", [row.id]);
    db.run(
      "INSERT INTO search_fts (record_id, layer, harness, project, title, body, tool_name) VALUES (?, 'turn', ?, ?, '', ?, ?)",
      [row.id, row.harness, row.project ?? null, row.text, row.toolName ?? null],
    );
  }
}

function insertDoc(db: SqliteDb, fts5: boolean, row: DocRow): void {
  db.run(
    `INSERT INTO docs (
      id, source_id, harness, kind, title, description, body, project, source_path,
      source_line, updated_ms, citation, hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source_id = excluded.source_id,
      harness = excluded.harness,
      kind = excluded.kind,
      title = excluded.title,
      description = excluded.description,
      body = excluded.body,
      project = excluded.project,
      source_path = excluded.source_path,
      source_line = excluded.source_line,
      updated_ms = excluded.updated_ms,
      citation = excluded.citation,
      hash = excluded.hash`,
    [
      row.id,
      row.sourceId,
      row.harness,
      row.kind,
      row.title,
      row.description ?? null,
      row.body,
      row.project ?? null,
      row.sourcePath,
      row.sourceLine ?? null,
      row.updatedMs ?? null,
      json(row.citation),
      row.hash,
    ],
  );

  if (fts5) {
    const body = row.description ? `${row.description}\n${row.body}` : row.body;
    db.run("DELETE FROM search_fts WHERE record_id = ?", [row.id]);
    db.run(
      "INSERT INTO search_fts (record_id, layer, harness, project, title, body, tool_name) VALUES (?, 'doc', ?, ?, ?, ?, NULL)",
      [row.id, row.harness, row.project ?? null, row.title, body],
    );
  }
}

function insertEvidence(db: SqliteDb, row: EvidenceRow): void {
  db.run(
    `INSERT INTO doc_evidence (
      id, doc_id, source_id, harness, session_id, turn_id, source_path, line, label
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      doc_id = excluded.doc_id,
      source_id = excluded.source_id,
      harness = excluded.harness,
      session_id = excluded.session_id,
      turn_id = excluded.turn_id,
      source_path = excluded.source_path,
      line = excluded.line,
      label = excluded.label`,
    [
      row.id,
      row.docId,
      row.sourceId,
      row.harness,
      row.sessionId ?? null,
      row.turnId ?? null,
      row.sourcePath ?? null,
      row.line ?? null,
      row.label,
    ],
  );
}

interface EvidenceDbRow {
  id: string;
  doc_id: string;
  source_id: string;
  harness: string;
  session_id: string | null;
  turn_id: string | null;
  source_path: string | null;
  line: number | null;
  label: string;
}

function createStore(path: string, db: SqliteDb, fts5: boolean): Store {
  let depth = 0;
  const tx = <T>(fn: () => T): T => {
    const savepoint = depth === 0 ? undefined : `opencode_memory_sp_${depth}`;
    if (savepoint) db.exec(`SAVEPOINT ${savepoint}`);
    else db.exec("BEGIN IMMEDIATE");
    depth += 1;
    let completed = false;
    try {
      const value = fn();
      if (savepoint) db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      else db.exec("COMMIT");
      completed = true;
      return value;
    } catch (error) {
      if (!completed) {
        try {
          if (savepoint) {
            db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            db.exec(`RELEASE SAVEPOINT ${savepoint}`);
          } else {
            db.exec("ROLLBACK");
          }
        } catch {
          // The original failure is the one worth reporting.
        }
      }
      throw error;
    } finally {
      depth -= 1;
    }
  };

  const removeSourceRecords = (id: string) => {
    if (fts5) {
      db.run(
        "DELETE FROM search_fts WHERE record_id IN (SELECT id FROM turns WHERE source_id = ?)",
        [id],
      );
      db.run(
        "DELETE FROM search_fts WHERE record_id IN (SELECT id FROM docs WHERE source_id = ?)",
        [id],
      );
    }
    db.run("DELETE FROM turns WHERE source_id = ?", [id]);
    db.run("DELETE FROM docs WHERE source_id = ?", [id]);
    db.run("DELETE FROM doc_evidence WHERE source_id = ?", [id]);
    db.run(
      "DELETE FROM sessions WHERE source_id = ? AND id NOT IN (SELECT DISTINCT session_id FROM turns)",
      [id],
    );
    db.run(
      "UPDATE sessions SET turn_count = (SELECT count(*) FROM turns WHERE session_id = sessions.id)",
    );
  };

  return {
    path,
    schemaVersion: SCHEMA_VERSION,
    fts5,
    db,
    transaction: tx,

    getMeta(key) {
      return db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [key])?.value;
    },

    setMeta(key, value) {
      db.run(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
      );
    },

    listSources() {
      return db.all<SourceDbRow>("SELECT * FROM sources ORDER BY id").map((row) => ({
        id: row.id,
        harness: row.harness,
        kind: row.kind,
        path: row.path,
        mtimeMs: row.mtime_ms,
        size: row.size,
        byteOffset: row.byte_offset,
        lineOffset: row.line_offset,
        checkpoint: parseJson<SourceCheckpoint>(row.checkpoint, {}),
        lastIndexedMs: row.last_indexed_ms,
        error: row.error,
        stats: parseJson<Record<string, number>>(row.stats, {}),
      }));
    },

    setSourceError(id, error) {
      db.run("UPDATE sources SET error = ? WHERE id = ?", [error, id]);
    },

    deleteSource(id) {
      tx(() => {
        removeSourceRecords(id);
        db.run("DELETE FROM sources WHERE id = ?", [id]);
      });
    },

    upsertSource(row) {
      db.run(
        `INSERT INTO sources (
          id, harness, kind, path, mtime_ms, size, byte_offset, line_offset,
          checkpoint, last_indexed_ms, error, stats
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          harness = excluded.harness,
          kind = excluded.kind,
          path = excluded.path,
          mtime_ms = excluded.mtime_ms,
          size = excluded.size`,
        [
          row.id,
          row.harness,
          row.kind,
          row.path,
          row.mtimeMs ?? null,
          row.size ?? null,
          row.byteOffset ?? null,
          row.lineOffset ?? null,
          json(row.checkpoint),
          row.lastIndexedMs ?? null,
          row.error ?? null,
          json(row.stats),
        ],
      );
    },

    updateSourceCheckpoint(id, checkpoint, stats) {
      db.run(
        `UPDATE sources
         SET byte_offset = ?, line_offset = ?, checkpoint = ?, last_indexed_ms = ?, stats = ?, error = NULL
         WHERE id = ?`,
        [
          checkpoint.byteOffset ?? null,
          checkpoint.lineOffset ?? null,
          json(checkpoint),
          Date.now(),
          json(stats),
          id,
        ],
      );
    },

    deleteSourceRecords(id) {
      tx(() => removeSourceRecords(id));
    },

    upsertSession(row) {
      db.run(
        `INSERT INTO sessions (
          id, source_id, harness, external_id, parent_id, project, directory, title,
          created_ms, updated_ms, turn_count, metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0), ?)
        ON CONFLICT(id) DO UPDATE SET
          source_id = excluded.source_id,
          harness = excluded.harness,
          external_id = excluded.external_id,
          parent_id = excluded.parent_id,
          project = excluded.project,
          directory = excluded.directory,
          title = excluded.title,
          created_ms = excluded.created_ms,
          updated_ms = excluded.updated_ms,
          turn_count = COALESCE(?, sessions.turn_count),
          metadata = excluded.metadata`,
        [
          row.id,
          row.sourceId,
          row.harness,
          row.externalId,
          row.parentId ?? null,
          row.project ?? null,
          row.directory ?? null,
          row.title ?? null,
          row.createdMs ?? null,
          row.updatedMs ?? null,
          row.turnCount ?? null,
          json(row.metadata),
          row.turnCount ?? null,
        ],
      );
    },

    upsertTurns(rows) {
      if (rows.length === 0) return;
      const sessionIds = [...new Set(rows.map((row) => row.sessionId))];
      tx(() => {
        for (const row of rows) insertTurn(db, fts5, row);
        for (const sessionId of sessionIds) {
          db.run(
            "UPDATE sessions SET turn_count = (SELECT count(*) FROM turns WHERE session_id = ?) WHERE id = ?",
            [sessionId, sessionId],
          );
        }
      });
    },

    upsertDocs(rows) {
      if (rows.length === 0) return;
      tx(() => {
        for (const row of rows) insertDoc(db, fts5, row);
      });
    },

    upsertEvidence(rows) {
      if (rows.length === 0) return;
      tx(() => {
        for (const row of rows) insertEvidence(db, row);
      });
    },

    getEvidence(docId) {
      return db
        .all<EvidenceDbRow>(
          "SELECT id, doc_id, source_id, harness, session_id, turn_id, source_path, line, label FROM doc_evidence WHERE doc_id = ? ORDER BY label, id",
          [docId],
        )
        .map((row) => ({
          id: row.id,
          docId: row.doc_id,
          sourceId: row.source_id,
          harness: row.harness,
          sessionId: row.session_id,
          turnId: row.turn_id,
          sourcePath: row.source_path,
          line: row.line,
          label: row.label,
        }));
    },

    deleteEvidenceForDoc(docId) {
      db.run("DELETE FROM doc_evidence WHERE doc_id = ?", [docId]);
    },

    deleteEvidenceForSource(sourceId) {
      db.run("DELETE FROM doc_evidence WHERE source_id = ?", [sourceId]);
    },

    acquireWriterLease(owner, ttlMs) {
      try {
        return tx(() => {
          const now = Date.now();
          const current = db.get<{ owner: string; expires_ms: number }>(
            "SELECT owner, expires_ms FROM writer_lease WHERE id = 1",
          );
          if (current && current.expires_ms > now && current.owner !== owner) {
            return false;
          }
          db.run(
            `INSERT INTO writer_lease (id, owner, pid, expires_ms) VALUES (1, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               owner = excluded.owner,
               pid = excluded.pid,
               expires_ms = excluded.expires_ms`,
            [owner, process.pid, now + ttlMs],
          );
          return true;
        });
      } catch (error) {
        if (isBusyError(error)) return false;
        throw error;
      }
    },

    renewWriterLease(owner, ttlMs) {
      return (
        db.run("UPDATE writer_lease SET expires_ms = ? WHERE id = 1 AND owner = ?", [
          Date.now() + ttlMs,
          owner,
        ]).changes > 0
      );
    },

    releaseWriterLease(owner) {
      db.run("DELETE FROM writer_lease WHERE id = 1 AND owner = ?", [owner]);
    },

    close() {
      db.close();
    },
  };
}

/** Optional capabilities used by tests and degraded runtimes. */
export interface OpenStoreOptions {
  fts5?: boolean;
}

/** Opens or creates the derived store at an absolute path. */
export async function openStore(
  path: string,
  options: OpenStoreOptions = {},
): Promise<OpenStoreResult> {
  const target = path === ":memory:" ? path : resolve(path);
  if (target !== ":memory:") {
    try {
      await mkdir(dirname(target), { recursive: true });
    } catch (error) {
      return { ok: false, reason: `cannot create ${dirname(target)}: ${describeError(error)}` };
    }
  }

  const opened = await openSqlite(target);
  if (!opened.ok) return opened;

  try {
    opened.db.exec("PRAGMA busy_timeout = 5000");
    opened.db.exec("PRAGMA journal_mode = WAL");
    opened.db.exec("PRAGMA synchronous = NORMAL");
    const existingFts =
      opened.db.get(
        "SELECT 1 AS present FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')",
        [FTS_TABLE],
      ) !== undefined;
    const fts5 = options.fts5 === false ? existingFts : (options.fts5 ?? hasFts5(opened.db));
    migrate(opened.db, { fts5 });
    return { ok: true, store: createStore(target, opened.db, fts5) };
  } catch (error) {
    opened.db.close();
    return { ok: false, reason: describeError(error) };
  }
}
