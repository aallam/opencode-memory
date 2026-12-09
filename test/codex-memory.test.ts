import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  createCodexMemoryAdapter,
  discoverCodexMemory,
  parseCodexMemory,
} from "../src/adapters/codex";
import type { Adapter, ParseBatch, SourceRef } from "../src/adapters/types";
import { openSqlite, openSqliteReadOnly } from "../src/runtime/sqlite";

const fixtureRoot = fileURLToPath(new URL("./fixtures/codex-memory/", import.meta.url));
const dirs: string[] = [];

async function copyFixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-codex-"));
  dirs.push(dir);
  const root = join(dir, "codex");
  await cp(fixtureRoot, root, { recursive: true });
  return root;
}

test("does not report absent optional memory files as skipped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-codex-"));
  dirs.push(dir);
  const root = join(dir, "codex");
  await mkdir(root, { recursive: true });

  const discovery = await discoverCodexMemory(root);

  expect(discovery.sources).toEqual([]);
  expect(discovery.skipped).toEqual([]);
});

async function collect(adapter: Adapter): Promise<{
  sources: SourceRef[];
  batches: ParseBatch[];
}> {
  const sources = (await adapter.discover()).sources;
  const batches: ParseBatch[] = [];
  for (const source of sources) {
    for await (const batch of adapter.parse(source)) batches.push(batch);
  }
  return { sources, batches };
}

async function createMemoryDb(
  root: string,
  options: { sourceUpdatedAt?: number } = {},
): Promise<string> {
  const path = join(root, "memories_1.sqlite");
  const opened = await openSqlite(path);
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.reason);
  opened.db.exec(`CREATE TABLE stage1_outputs (
    thread_id TEXT PRIMARY KEY,
    source_updated_at INTEGER NOT NULL,
    raw_memory TEXT NOT NULL,
    rollout_summary TEXT NOT NULL,
    rollout_slug TEXT,
    generated_at INTEGER NOT NULL,
    usage_count INTEGER,
    last_usage INTEGER
  )`);
  opened.db.run(
    `INSERT INTO stage1_outputs (
      thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug,
      generated_at, usage_count, last_usage
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "thread-1",
      options.sourceUpdatedAt ?? Math.floor(Date.now() / 1000) + 3_600,
      "description: Fix the provider regression.\ncwd: /Users/fixture\nrollout_path: /Users/fixture/.codex/sessions/rollout-aaaa.jsonl",
      "# Fixed the provider regression\n\nOutcome: success",
      "provider-fix",
      Math.floor(Date.now() / 1000),
      2,
      1,
    ],
  );
  opened.db.close();
  return path;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Codex memory adapter", () => {
  test("splits MEMORY.md by task group and links rollouts", async () => {
    const adapter = createCodexMemoryAdapter({ root: fixtureRoot });
    const { batches } = await collect(adapter);
    const groups = batches
      .flatMap((batch) => batch.docs)
      .filter((doc) => doc.kind === "memory-group");

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      title: "Terraform provider fix",
      description: "Fix a provider regression.",
      project: "/Users/fixture",
    });
    expect(groups[1]).toMatchObject({
      title: "Personal skills",
      project: "/Users/skills",
    });

    const evidence = batches.flatMap((batch) => batch.evidence);
    expect(evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: "codex:thread-1",
          label: "rollout summary",
          sourcePath: expect.stringContaining("rollout-aaaa.jsonl"),
        }),
      ]),
    );
    expect(evidence.find((row) => row.label === "rollout summary")?.line).toBeUndefined();
  });

  test("parses profile sections, raw threads and extensions", async () => {
    const adapter = createCodexMemoryAdapter({ root: fixtureRoot });
    const { batches } = await collect(adapter);
    const docs = batches.flatMap((batch) => batch.docs);
    const titles = docs.map((doc) => doc.title);

    expect(titles).toEqual(
      expect.arrayContaining(["User Profile", "User preferences", "Thread thread-1"]),
    );
    expect(docs.some((doc) => doc.kind === "memory-extension")).toBe(true);
    expect(docs.some((doc) => doc.kind === "rollout-summary")).toBe(true);
  });

  test("parses SQLite rows and prefers them over rollout summary files", async () => {
    const root = await copyFixture();
    const dbPath = await createMemoryDb(root);

    const sources = (await discoverCodexMemory(root)).sources;
    expect(sources.some((source) => source.id === "codex-sqlite:memories")).toBe(true);
    expect(sources.some((source) => source.path.includes("rollout_summaries"))).toBe(false);

    const sqliteSource = sources.find((source) => source.kind === "codex-sqlite");
    expect(sqliteSource).toBeDefined();
    if (!sqliteSource) return;

    const batches: ParseBatch[] = [];
    for await (const batch of parseCodexMemory(sqliteSource)) batches.push(batch);
    const docs = batches.flatMap((batch) => batch.docs);
    const evidence = batches.flatMap((batch) => batch.evidence);

    expect(docs).toHaveLength(2);
    expect(docs.map((doc) => doc.id)).toEqual(
      expect.arrayContaining(["codex:thread:thread-1:raw", "codex:thread:thread-1:summary"]),
    );
    expect(evidence).toHaveLength(2);
    expect(evidence[0]).toMatchObject({
      sessionId: "codex:thread-1",
      label: "thread",
      sourcePath: expect.stringContaining("rollout-aaaa.jsonl"),
    });
    expect(evidence[0]?.line).toBeUndefined();
    expect(batches[0]?.checkpoint.maxGeneratedAt).toBeGreaterThan(0);
    expect(dbPath).toContain("memories_1.sqlite");
  });

  test("keeps SQLite canonical when the rollout file is newer", async () => {
    const root = await copyFixture();
    await createMemoryDb(root, { sourceUpdatedAt: 1 });

    const adapter = createCodexMemoryAdapter({ root });
    const { batches } = await collect(adapter);
    const docs = batches.flatMap((batch) => batch.docs);
    const ids = docs.map((doc) => doc.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(docs.filter((doc) => doc.id.startsWith("codex:thread:thread-1:"))).toHaveLength(2);
    expect(
      docs.some((doc) => doc.sourcePath.endsWith("raw_memories.md") && doc.id.includes("thread-1")),
    ).toBe(false);
  });

  test("does not modify the source database", async () => {
    const root = await copyFixture();
    const dbPath = await createMemoryDb(root);
    const before = createHash("sha1")
      .update(await readFile(dbPath))
      .digest("hex");

    const sources = (await discoverCodexMemory(root)).sources;
    const sqliteSource = sources.find((source) => source.kind === "codex-sqlite");
    expect(sqliteSource).toBeDefined();
    if (!sqliteSource) return;
    for await (const _batch of parseCodexMemory(sqliteSource)) {
      // Drain the parser.
    }

    const after = createHash("sha1")
      .update(await readFile(dbPath))
      .digest("hex");
    expect(after).toBe(before);

    const opened = await openSqliteReadOnly(dbPath);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(() =>
      opened.db.run(
        "INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, generated_at) VALUES (?, ?, ?, ?, ?)",
        ["other", 1, "x", "y", 1],
      ),
    ).toThrow();
    opened.db.close();
  });
});
