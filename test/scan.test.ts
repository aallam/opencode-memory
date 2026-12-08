import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { Adapter, ParseBatch, SkippedSource, SourceRef } from "../src/adapters/types";
import { runScan } from "../src/index/scan";
import { openStore, type Store } from "../src/index/store";

const dirs: string[] = [];
const stores: Store[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-scan-"));
  dirs.push(dir);
  return dir;
}

async function newStore(): Promise<Store> {
  const opened = await openStore(join(await tempDir(), "index.db"));
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.reason);
  stores.push(opened.store);
  return opened.store;
}

async function source(path: string, kind: SourceRef["kind"] = "claude-jsonl"): Promise<SourceRef> {
  const info = await stat(path);
  return {
    id: `test:${path}`,
    harness: "claude",
    kind,
    path,
    mtimeMs: info.mtimeMs,
    size: info.size,
    checkpoint: {},
  };
}

function turn(sourceId: string, text: string) {
  return {
    id: `${sourceId}:turn`,
    sourceId,
    sessionId: `${sourceId}:session`,
    harness: "claude" as const,
    seq: 1,
    role: "user",
    kind: "message",
    text,
    hash: "hash",
  };
}

function adapter(
  discover: () => Promise<{ sources: SourceRef[]; skipped: SkippedSource[] }>,
  parse: Adapter["parse"],
): Adapter {
  return { id: "test", discover, parse };
}

afterEach(async () => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // Already closed by a test.
    }
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("scan orchestration", () => {
  test("skips an unchanged source", async () => {
    const store = await newStore();
    const path = join(await tempDir(), "memory.md");
    await writeFile(path, "one", "utf8");
    let calls = 0;
    const one = await source(path, "claude-memory");
    const fake = adapter(
      async () => ({ sources: [one], skipped: [] }),
      async function* (input) {
        calls += 1;
        const text = await readFile(input.path, "utf8");
        yield {
          sourceId: input.id,
          sessions: [],
          turns: [turn(input.id, text)],
          docs: [],
          evidence: [],
          checkpoint: { byteOffset: Buffer.byteLength(text) },
          stats: { turns: 1 },
        } satisfies ParseBatch;
      },
    );

    await runScan(store, [fake], { scanBudgetMs: 60_000, concurrency: 1 });
    await runScan(store, [fake], { scanBudgetMs: 60_000, concurrency: 1 });

    expect(calls).toBe(1);
  });

  test("resumes a grown file from its byte checkpoint", async () => {
    const store = await newStore();
    const path = join(await tempDir(), "session.jsonl");
    await writeFile(path, "one\n", "utf8");
    const seen: number[] = [];
    let one = await source(path, "claude-jsonl");
    const fake = adapter(
      async () => ({ sources: [one], skipped: [] }),
      async function* (input) {
        seen.push(input.checkpoint.byteOffset ?? 0);
        const text = await readFile(input.path, "utf8");
        yield {
          sourceId: input.id,
          sessions: [],
          turns: [turn(input.id, text)],
          docs: [],
          evidence: [],
          checkpoint: { byteOffset: Buffer.byteLength(text) },
          stats: { turns: 1 },
        } satisfies ParseBatch;
      },
    );

    await runScan(store, [fake], { scanBudgetMs: 60_000, concurrency: 1 });
    await writeFile(path, "one\ntwo\n", "utf8");
    one = await source(path, "claude-jsonl");
    await runScan(store, [fake], { scanBudgetMs: 60_000, concurrency: 1 });

    expect(seen).toEqual([0, 4]);
  });

  test("continues after an adapter parse failure", async () => {
    const store = await newStore();
    const goodPath = join(await tempDir(), "good.md");
    const badPath = join(await tempDir(), "bad.md");
    await writeFile(goodPath, "good", "utf8");
    await writeFile(badPath, "bad", "utf8");
    const good = await source(goodPath, "claude-memory");
    const bad = await source(badPath, "claude-memory");

    const failing = adapter(
      async () => ({ sources: [bad], skipped: [] }),
      async function* () {
        throw new Error("parse failed");
      },
    );
    const working = adapter(
      async () => ({ sources: [good], skipped: [] }),
      async function* (input) {
        const text = await readFile(input.path, "utf8");
        yield {
          sourceId: input.id,
          sessions: [],
          turns: [turn(input.id, text)],
          docs: [],
          evidence: [],
          checkpoint: { byteOffset: Buffer.byteLength(text) },
          stats: { turns: 1 },
        } satisfies ParseBatch;
      },
    );

    const result = await runScan(store, [failing, working], {
      scanBudgetMs: 60_000,
      concurrency: 1,
    });

    expect(result.errors).toBe(1);
    expect(store.listSources().find((row) => row.id === bad.id)?.error).toContain("parse failed");
    expect(store.db.get<{ n: number }>("SELECT count(*) AS n FROM turns")?.n).toBe(1);
  });

  test("deletes sources that disappeared and records skipped candidates", async () => {
    const store = await newStore();
    const firstPath = join(await tempDir(), "first.md");
    const secondPath = join(await tempDir(), "second.md");
    await writeFile(firstPath, "first", "utf8");
    await writeFile(secondPath, "second", "utf8");
    const first = await source(firstPath, "claude-memory");
    const second = await source(secondPath, "claude-memory");
    const skipped: SkippedSource[] = [{ path: "/skipped/link", reason: "symlink" }];

    const both = adapter(
      async () => ({ sources: [first, second], skipped }),
      async function* (input) {
        const text = await readFile(input.path, "utf8");
        yield {
          sourceId: input.id,
          sessions: [],
          turns: [turn(input.id, text)],
          docs: [],
          evidence: [],
          checkpoint: { byteOffset: Buffer.byteLength(text) },
          stats: { turns: 1 },
        } satisfies ParseBatch;
      },
    );
    await runScan(store, [both], { scanBudgetMs: 60_000, concurrency: 1 });

    const onlyFirst = adapter(async () => ({ sources: [first], skipped }), both.parse);
    const result = await runScan(store, [onlyFirst], {
      scanBudgetMs: 60_000,
      concurrency: 1,
    });

    expect(result.skipped).toBe(1);
    expect(store.listSources().map((row) => row.id)).toEqual([first.id]);
    expect(store.getMeta("last_scan_skipped")).toContain("/skipped/link");
  });
});
