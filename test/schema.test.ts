import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { migrate, SCHEMA_VERSION } from "../src/index/schema";
import {
  openStore,
  type DocRow,
  type EvidenceRow,
  type SessionRow,
  type SourceRow,
  type Store,
  type TurnRow,
} from "../src/index/store";
import { openSqlite } from "../src/runtime/sqlite";

const dirs: string[] = [];
const stores: Store[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "opencode-memory-"));
  dirs.push(dir);
  return dir;
}

async function newStoreAt(path: string, options: { fts5?: boolean } = {}): Promise<Store> {
  const opened = await openStore(path, options);
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.reason);
  stores.push(opened.store);
  return opened.store;
}

async function newStore(): Promise<Store> {
  return newStoreAt(join(tempDir(), "index.db"));
}

function source(id = "source:1"): SourceRow {
  return { id, harness: "claude", kind: "claude-memory", path: `/memory/${id}` };
}

function session(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: "session:1",
    sourceId: "source:1",
    harness: "opencode",
    externalId: "session:1",
    ...overrides,
  };
}

function turn(id: string, text: string, overrides: Partial<TurnRow> = {}): TurnRow {
  return {
    id,
    sourceId: "source:1",
    sessionId: "session:1",
    harness: "opencode",
    seq: 1,
    role: "user",
    kind: "message",
    text,
    hash: "hash",
    ...overrides,
  };
}

function doc(id: string): DocRow {
  return {
    id,
    sourceId: "source:1",
    harness: "claude",
    kind: "memory-page",
    title: "Retry policy",
    description: "How retries work",
    body: "Retry with backoff",
    sourcePath: "/memory/retry.md",
    hash: "hash",
  };
}

function evidence(id: string): EvidenceRow {
  return {
    id,
    docId: "doc:1",
    sourceId: "source:1",
    harness: "claude",
    sessionId: "claude:session:1",
    label: "origin session",
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // The test may have closed it already.
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("index schema", () => {
  test("migrates a fresh database and records the schema version", async () => {
    const path = join(tempDir(), "index.db");
    const opened = await openSqlite(path);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    migrate(opened.db);
    const version = opened.db.get<{ user_version: number }>("PRAGMA user_version");
    expect(Number(version?.user_version)).toBe(SCHEMA_VERSION);

    const tables = opened.db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
      .map((row) => row.name);
    expect(tables).toEqual(
      expect.arrayContaining([
        "meta",
        "sources",
        "sessions",
        "turns",
        "docs",
        "doc_evidence",
        "search_fts",
        "writer_lease",
      ]),
    );
    opened.db.close();
  });

  test("rebuilds a stale lower schema instead of failing", async () => {
    const path = join(tempDir(), "index.db");
    const opened = await openSqlite(path);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    opened.db.exec("PRAGMA user_version = 0");
    opened.db.exec("CREATE TABLE turns (id TEXT)");

    migrate(opened.db);

    const version = opened.db.get<{ user_version: number }>("PRAGMA user_version");
    expect(Number(version?.user_version)).toBe(SCHEMA_VERSION);
    const columns = opened.db
      .all<{ name: string }>("PRAGMA table_info(turns)")
      .map((row) => row.name);
    expect(columns).toContain("source_id");
    opened.db.close();
  });

  test("refuses a store written by a newer schema", async () => {
    const path = join(tempDir(), "index.db");
    const opened = await openSqlite(path);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    opened.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    opened.db.close();

    const result = await openStore(path);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("newer");
  });

  test("writer lease is exclusive and can be released", async () => {
    const store = await newStore();
    expect(store.acquireWriterLease("a", 1_000)).toBe(true);
    expect(store.acquireWriterLease("b", 1_000)).toBe(false);
    expect(store.renewWriterLease("a", 1_000)).toBe(true);
    expect(store.renewWriterLease("b", 1_000)).toBe(false);
    store.releaseWriterLease("a");
    expect(store.acquireWriterLease("b", 1_000)).toBe(true);
  });

  test("hands the writer lease over after expiry", async () => {
    const store = await newStore();
    let now = 1_000_000;
    const date = vi.spyOn(Date, "now").mockImplementation(() => now);

    expect(store.acquireWriterLease("a", 100)).toBe(true);
    expect(store.acquireWriterLease("b", 100)).toBe(false);
    now += 101;
    expect(store.acquireWriterLease("b", 100)).toBe(true);
    date.mockRestore();
  });

  test("treats a busy writer lease as contention", async () => {
    const path = join(tempDir(), "index.db");
    const first = await newStoreAt(path);
    const second = await newStoreAt(path);
    second.db.exec("PRAGMA busy_timeout = 50");
    first.db.exec("BEGIN IMMEDIATE");
    try {
      expect(second.acquireWriterLease("b", 1_000)).toBe(false);
    } finally {
      first.db.exec("ROLLBACK");
    }
  });

  test("upserts turns into the FTS index", async () => {
    const store = await newStore();
    store.upsertTurns([turn("turn:1", "ECONNREFUSED retry with backoff")]);

    const rows = store.db.all<{ record_id: string }>(
      "SELECT record_id FROM search_fts WHERE search_fts MATCH ?",
      ["econnrefused"],
    );
    expect(rows).toEqual([{ record_id: "turn:1" }]);
  });

  test("opens and writes when FTS5 is unavailable", async () => {
    const opened = await openStore(join(tempDir(), "index.db"), { fts5: false });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const store = opened.store;
    expect(store.fts5).toBe(false);
    store.upsertTurns([turn("turn:1", "retry")]);
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM turns")?.n).toBe(1);
    expect(
      store.db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'search_fts'"),
    ).toEqual([]);
    store.close();
  });

  test("reuses an existing FTS index when disabled is requested", async () => {
    const path = join(tempDir(), "index.db");
    const first = await newStoreAt(path);
    first.upsertTurns([turn("turn:1", "retry")]);
    first.close();

    const reopened = await newStoreAt(path, { fts5: false });
    expect(reopened.fts5).toBe(true);
    expect(
      reopened.db.all("SELECT record_id FROM search_fts WHERE search_fts MATCH ?", ["retry"]),
    ).toEqual([{ record_id: "turn:1" }]);
  });

  test("backfills FTS when it becomes available later", async () => {
    const path = join(tempDir(), "index.db");
    const first = await newStoreAt(path, { fts5: false });
    first.upsertTurns([turn("turn:1", "ECONNREFUSED retry")]);
    first.close();

    const reopened = await newStoreAt(path);
    expect(reopened.fts5).toBe(true);
    expect(
      reopened.db.all("SELECT record_id FROM search_fts WHERE search_fts MATCH ?", [
        "econnrefused",
      ]),
    ).toEqual([{ record_id: "turn:1" }]);
  });

  test("derives the session turn count from stored turns", async () => {
    const store = await newStore();
    store.upsertSource(source());
    store.upsertSession(session());
    store.upsertTurns([turn("turn:1", "one"), turn("turn:2", "two", { seq: 2 })]);

    const count = () =>
      store.db.get<{ turn_count: number }>("SELECT turn_count FROM sessions WHERE id = ?", [
        "session:1",
      ])?.turn_count;
    expect(count()).toBe(2);
    store.upsertTurns([turn("turn:3", "three", { seq: 3 })]);
    expect(count()).toBe(3);
  });

  test("preserves a session turn count when a later upsert omits it", async () => {
    const store = await newStore();
    const base = session();
    store.upsertSession({ ...base, turnCount: 3 });
    store.upsertSession({ ...base, title: "renamed" });

    const row = store.db.get<{ turn_count: number; title: string }>(
      "SELECT turn_count, title FROM sessions WHERE id = ?",
      ["session:1"],
    );
    expect(row?.turn_count).toBe(3);
    expect(row?.title).toBe("renamed");
  });

  test("commits a multi-operation batch in one transaction", async () => {
    const store = await newStore();
    store.transaction(() => {
      store.upsertSource(source());
      store.upsertSession(session());
      store.upsertTurns([turn("turn:1", "retry")]);
      store.upsertDocs([doc("doc:1")]);
      store.upsertEvidence([evidence("evidence:1")]);
      store.updateSourceCheckpoint("source:1", { byteOffset: 10 }, { turns: 1 });
    });

    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM turns")?.n).toBe(1);
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM docs")?.n).toBe(1);
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM doc_evidence")?.n).toBe(1);
    expect(store.getMeta("missing")).toBeUndefined();
    expect(
      store.db.get<{ last_indexed_ms: number }>(
        "SELECT last_indexed_ms FROM sources WHERE id = ?",
        ["source:1"],
      )?.last_indexed_ms,
    ).toBeGreaterThan(0);
  });

  test("rolls back a failed batch completely", async () => {
    const store = await newStore();
    expect(() =>
      store.transaction(() => {
        store.upsertSession(session());
        store.upsertTurns([turn("turn:1", "retry")]);
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM sessions")?.n).toBe(0);
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM turns")?.n).toBe(0);
  });

  test("rolls back only the inner savepoint when a nested batch fails", async () => {
    const store = await newStore();
    store.transaction(() => {
      store.upsertTurns([turn("turn:1", "outer")]);
      try {
        store.transaction(() => {
          store.upsertTurns([turn("turn:2", "inner")]);
          throw new Error("inner");
        });
      } catch {
        // The outer transaction continues.
      }
    });

    expect(
      store.db.all<{ id: string }>("SELECT id FROM turns ORDER BY id").map((row) => row.id),
    ).toEqual(["turn:1"]);
  });

  test("deletes a source's turns, docs, evidence, sessions and FTS rows together", async () => {
    const store = await newStore();
    store.upsertSource(source());
    store.upsertSession(session());
    store.upsertTurns([turn("turn:1", "retry policy")]);
    store.upsertDocs([doc("doc:1")]);
    store.upsertEvidence([evidence("evidence:1")]);

    store.deleteSourceRecords("source:1");

    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM turns")?.n).toBe(0);
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM docs")?.n).toBe(0);
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM doc_evidence")?.n).toBe(0);
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM sessions")?.n).toBe(0);
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM search_fts")?.n).toBe(0);
  });

  test("keeps a session that still has turns from another source", async () => {
    const store = await newStore();
    store.upsertSource(source("source:1"));
    store.upsertSession(session());
    store.upsertTurns([turn("turn:1", "other", { sourceId: "source:2" })]);

    store.deleteSourceRecords("source:1");

    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM sessions")?.n).toBe(1);
    expect(
      store.db.get<{ turn_count: number }>("SELECT turn_count FROM sessions WHERE id = ?", [
        "session:1",
      ])?.turn_count,
    ).toBe(1);
  });

  test("lists and deletes sources with their records", async () => {
    const store = await newStore();
    store.upsertSource(source("source:1"));
    store.upsertSource(source("source:2"));
    store.upsertSession(session({ sourceId: "source:2" }));
    store.upsertTurns([turn("turn:1", "retry", { sourceId: "source:2" })]);

    expect(store.listSources().map((row) => row.id)).toEqual(["source:1", "source:2"]);
    store.deleteSource("source:2");
    expect(store.listSources().map((row) => row.id)).toEqual(["source:1"]);
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM turns")?.n).toBe(0);
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM sessions")?.n).toBe(0);
  });

  test("keeps a source error across rediscovery until a checkpoint clears it", async () => {
    const store = await newStore();
    store.upsertSource({ ...source(), error: "old failure" });
    store.upsertSource({ ...source(), error: null });

    expect(
      store.db.get<{ error: string | null }>("SELECT error FROM sources WHERE id = ?", ["source:1"])
        ?.error,
    ).toBe("old failure");

    store.updateSourceCheckpoint("source:1", {}, {});
    expect(
      store.db.get<{ error: string | null }>("SELECT error FROM sources WHERE id = ?", ["source:1"])
        ?.error,
    ).toBeNull();
  });

  test("round trips meta and evidence values", async () => {
    const store = await newStore();
    store.setMeta("last_scan_at", "123");
    expect(store.getMeta("last_scan_at")).toBe("123");

    store.upsertEvidence([evidence("evidence:1")]);
    expect(store.getEvidence("doc:1")).toEqual([
      {
        id: "evidence:1",
        docId: "doc:1",
        sourceId: "source:1",
        harness: "claude",
        sessionId: "claude:session:1",
        turnId: null,
        sourcePath: null,
        line: null,
        label: "origin session",
      },
    ]);

    store.deleteEvidenceForSource("source:1");
    expect(store.getEvidence("doc:1")).toEqual([]);
  });

  test("deletes evidence for one document without touching another", async () => {
    const store = await newStore();
    store.upsertEvidence([evidence("evidence:1"), { ...evidence("evidence:2"), docId: "doc:2" }]);

    store.deleteEvidenceForDoc("doc:1");
    expect(store.getEvidence("doc:1")).toEqual([]);
    expect(store.getEvidence("doc:2")).toHaveLength(1);
  });

  test("updates a source checkpoint", async () => {
    const store = await newStore();
    store.upsertSource(source());
    store.updateSourceCheckpoint("source:1", { byteOffset: 42, lineOffset: 3 }, { docs: 2 });

    const row = store.db.get<{
      byte_offset: number;
      line_offset: number;
      checkpoint: string;
      error: string | null;
      stats: string;
    }>("SELECT byte_offset, line_offset, checkpoint, error, stats FROM sources WHERE id = ?", [
      "source:1",
    ]);
    expect(row?.byte_offset).toBe(42);
    expect(row?.line_offset).toBe(3);
    expect(JSON.parse(row?.checkpoint ?? "{}")).toEqual({ byteOffset: 42, lineOffset: 3 });
    expect(row?.error).toBeNull();
    expect(JSON.parse(row?.stats ?? "{}")).toEqual({ docs: 2 });
  });
});
