import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { Adapter } from "../src/adapters/types";
import { parseArgs } from "../src/cli/args";
import { collectStatus, formatStatus } from "../src/cli/status";
import { openStore } from "../src/index/store";
import { seedDoc, seedSession, seedTurn } from "./support/store";

const adapter: Adapter = {
  id: "test",
  discover: async () => ({ sources: [], skipped: [] }),
  parse: async function* () {
    return;
  },
};

describe("status CLI", () => {
  test("reads counts, metadata and writer state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      const store = opened.store;
      seedSession(store, { id: "opencode:cli" });
      seedTurn(store, { sessionId: "opencode:cli", text: "hello" });
      seedDoc(store, { title: "Doc", body: "Body" });
      store.setMeta("last_scan_at", "1234");
      store.acquireWriterLease("cli-test", 60_000);
      store.close();

      const status = await collectStatus(path);
      const text = formatStatus(status);

      expect(status.schemaVersion).toBe(2);
      expect(status.fts5).toBe(true);
      expect(status.lastScanAt).toBe(1234);
      expect(status.counts.turns).toBe(1);
      expect(status.counts.docs).toBe(1);
      expect(status.writerLease?.owner).toBe("cli-test");
      expect(text).toContain("Counts:");
      expect(text).toContain("Writer lease: active");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("estimates source coverage from discovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      const store = opened.store;
      store.upsertSource({
        id: "source:one",
        harness: "claude",
        kind: "claude-jsonl",
        path: "/one.jsonl",
        mtimeMs: 1_000,
        size: 100,
        byteOffset: 100,
        lastIndexedMs: 900,
        stats: {},
      });
      store.close();

      const status = await collectStatus(path, {
        progress: true,
        discovery: async () => ({
          sources: [
            {
              adapter,
              source: {
                id: "source:one",
                harness: "claude",
                kind: "claude-jsonl",
                path: "/one.jsonl",
                mtimeMs: 1_000,
                size: 100,
                checkpoint: {},
              },
            },
            {
              adapter,
              source: {
                id: "source:two",
                harness: "claude",
                kind: "claude-jsonl",
                path: "/two.jsonl",
                mtimeMs: 2_000,
                size: 100,
                checkpoint: {},
              },
            },
          ],
          skipped: [{ path: "/skip", reason: "symlink" }],
        }),
      });

      expect(status.progress).toMatchObject({
        approximate: true,
        sourcesDiscovered: 2,
        filesDiscovered: 2,
        filesIndexed: 1,
        filesPending: 1,
        filePercent: 50,
        databases: 0,
        erroredSources: 0,
        skipped: 1,
      });
      expect(formatStatus(status)).toContain("Progress: ~50% files");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parses CLI arguments and rejects invalid flags", () => {
    expect(parseArgs(["status", "--json", "--progress"])).toMatchObject({
      json: true,
      progress: true,
    });
    expect(parseArgs(["--store=~/index.db"]).storePath).toBe(join(homedir(), "index.db"));
    expect(parseArgs(["--store", "~/index.db"]).storePath).toBe(join(homedir(), "index.db"));
    expect(parseArgs(["--help", "--bogus"]).help).toBe(true);
    expect(() => parseArgs(["--store"])).toThrow("--store requires a path");
    expect(() => parseArgs(["--store", "--json"])).toThrow("--store requires a path");
    expect(() => parseArgs(["--bogus"])).toThrow("unknown argument");
  });

  test("reports missing and empty stores as errors", async () => {
    await expect(collectStatus(join(tmpdir(), "opencode-memory-missing.db"))).rejects.toThrow(
      /cannot open/,
    );

    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    try {
      const path = join(dir, "empty.db");
      await writeFile(path, "");
      await expect(collectStatus(path)).rejects.toThrow(/no such table/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports a schema without FTS5", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path, { fts5: false });
      if (!opened.ok) throw new Error(opened.reason);
      opened.store.close();

      const status = await collectStatus(path);

      expect(status.fts5).toBe(false);
      expect(formatStatus(status)).toContain("FTS5: no");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("excludes errored and incomplete sources from progress", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      const store = opened.store;
      store.upsertSource({
        id: "source:error",
        harness: "codex",
        kind: "codex-jsonl",
        path: "/error.jsonl",
        mtimeMs: 1_000,
        size: 100,
        byteOffset: 100,
        stats: {},
      });
      store.setSourceError("source:error", "boom");
      store.upsertSource({
        id: "source:partial",
        harness: "codex",
        kind: "codex-jsonl",
        path: "/partial.jsonl",
        mtimeMs: 1_000,
        size: 100,
        byteOffset: 50,
        stats: {},
      });
      store.close();

      const status = await collectStatus(path, {
        progress: true,
        discovery: async () => ({
          sources: [
            discoverySource("source:error", "/error.jsonl"),
            discoverySource("source:partial", "/partial.jsonl"),
          ],
          skipped: [],
        }),
      });

      expect(status.progress).toMatchObject({
        filesDiscovered: 2,
        filesIndexed: 0,
        filesPending: 2,
        filePercent: 0,
        erroredSources: 1,
      });
      expect(formatStatus(status)).toContain("Errored sources: 1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports no file progress when discovery is empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      opened.store.close();

      const status = await collectStatus(path, {
        progress: true,
        discovery: async () => ({ sources: [], skipped: [] }),
      });

      expect(status.progress?.filePercent).toBeNull();
      expect(formatStatus(status)).toContain("n/a (no file sources)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function discoverySource(id: string, path: string) {
  return {
    adapter,
    source: {
      id,
      harness: "codex" as const,
      kind: "codex-jsonl" as const,
      path,
      mtimeMs: 1_000,
      size: 100,
      checkpoint: {},
    },
  };
}
