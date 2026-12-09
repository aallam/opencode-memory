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

  test("retries an errored source when it is unchanged", async () => {
    const store = await newStore();
    const path = join(await tempDir(), "retry.md");
    await writeFile(path, "retry", "utf8");
    const retry = await source(path, "claude-memory");
    let fail = true;
    let calls = 0;
    const fake = adapter(
      async () => ({ sources: [retry], skipped: [] }),
      async function* (input) {
        calls += 1;
        if (fail) throw new Error("transient failure");
        yield {
          sourceId: input.id,
          sessions: [],
          turns: [turn(input.id, "retry")],
          docs: [],
          evidence: [],
          checkpoint: { byteOffset: 5 },
          stats: { turns: 1 },
        } satisfies ParseBatch;
      },
    );

    await runScan(store, [fake], { scanBudgetMs: 60_000, concurrency: 1 });
    expect(store.listSources().find((row) => row.id === retry.id)?.error).toContain(
      "transient failure",
    );

    fail = false;
    const result = await runScan(store, [fake], { scanBudgetMs: 60_000, concurrency: 1 });

    expect(result.errors).toBe(0);
    expect(calls).toBe(2);
    expect(store.listSources().find((row) => row.id === retry.id)?.error).toBeNull();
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

  test("keeps vanished sources when pruning is deferred", async () => {
    const store = await newStore();
    const path = join(await tempDir(), "kept.md");
    await writeFile(path, "kept", "utf8");
    const kept = await source(path, "claude-memory");
    const fake = adapter(
      async () => ({ sources: [kept], skipped: [] }),
      async function* (input) {
        yield {
          sourceId: input.id,
          sessions: [],
          turns: [turn(input.id, "kept")],
          docs: [],
          evidence: [],
          checkpoint: { byteOffset: 4 },
          stats: { turns: 1 },
        } satisfies ParseBatch;
      },
    );
    await runScan(store, [fake], { scanBudgetMs: 60_000, concurrency: 1 });

    const empty = adapter(async () => ({ sources: [], skipped: [] }), fake.parse);
    await runScan(store, [empty], {
      scanBudgetMs: 60_000,
      concurrency: 1,
      pruneMissing: false,
    });

    expect(store.listSources().map((row) => row.id)).toEqual([kept.id]);
  });

  test("processes instructions and curated memory before newer transcripts", async () => {
    const store = await newStore();
    const instructionPath = join(await tempDir(), "AGENTS.md");
    const transcriptPath = join(await tempDir(), "transcript.jsonl");
    await writeFile(instructionPath, "instructions", "utf8");
    await writeFile(transcriptPath, "transcript", "utf8");
    const instruction = await source(instructionPath, "instructions");
    const transcript = await source(transcriptPath, "codex-jsonl");
    transcript.mtimeMs = instruction.mtimeMs + 60_000;
    const order: string[] = [];
    const fake = adapter(
      async () => ({ sources: [transcript, instruction], skipped: [] }),
      async function* (input) {
        order.push(input.kind);
      },
    );

    await runScan(store, [fake], { scanBudgetMs: 60_000, concurrency: 1 });

    expect(order).toEqual(["instructions", "codex-jsonl"]);
  });

  test("skips sources larger than maxSourceBytes", async () => {
    const store = await newStore();
    const path = join(await tempDir(), "large.md");
    await writeFile(path, "x".repeat(100), "utf8");
    const large = await source(path, "claude-memory");
    let parsed = false;
    const fake = adapter(
      async () => ({ sources: [large], skipped: [] }),
      async function* () {
        parsed = true;
      },
    );

    const result = await runScan(store, [fake], {
      maxSourceBytes: 10,
      scanBudgetMs: 60_000,
      concurrency: 1,
    });

    expect(parsed).toBe(false);
    expect(result.skipped).toBe(1);
    expect(store.getMeta("last_scan_skipped")).toContain("too-large");
  });
});
