import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Adapter, ParseBatch, SourceRef } from "../src/adapters/types";
import { openStore, type Store } from "../src/index/store";
import { createWriter, type Writer } from "../src/index/writer";
import { createLogger } from "../src/log";

const dirs: string[] = [];
const stores: Store[] = [];
const writers: Writer[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-writer-"));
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

async function source(path: string): Promise<SourceRef> {
  const info = await stat(path);
  return {
    id: `writer:${path}`,
    harness: "claude",
    kind: "claude-memory",
    path,
    mtimeMs: info.mtimeMs,
    size: info.size,
    checkpoint: {},
  };
}

afterEach(async () => {
  for (const writer of writers.splice(0)) await writer.stop();
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // Already closed.
    }
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("background writer", () => {
  test("runs a scan slice and reports status", async () => {
    const store = await newStore();
    const dir = await tempDir();
    const path = join(dir, "memory.md");
    await writeFile(path, "wrapper", "utf8");
    const one = await source(path);
    let calls = 0;

    const fake: Adapter = {
      id: "test",
      discover: async () => ({ sources: [one], skipped: [] }),
      parse: async function* (input) {
        calls += 1;
        const text = await readFile(input.path, "utf8");
        yield {
          sourceId: input.id,
          sessions: [],
          turns: [
            {
              id: `${input.id}:turn`,
              sourceId: input.id,
              sessionId: `${input.id}:session`,
              harness: "claude",
              seq: 1,
              role: "user",
              kind: "message",
              text,
              hash: "hash",
            },
          ],
          docs: [],
          evidence: [],
          checkpoint: { byteOffset: Buffer.byteLength(text) },
          stats: { turns: 1 },
        } satisfies ParseBatch;
      },
    };

    const writer = createWriter(
      store,
      [fake],
      {
        owner: "writer-test",
        scanIntervalMs: 60_000,
        idleDelayMs: 5,
        scanBudgetMs: 60_000,
        leaseTtlMs: 2_000,
      },
      createLogger({ path: join(dir, "recall.log"), enabled: false }),
    );
    writers.push(writer);
    writer.start();

    await vi.waitFor(() => expect(writer.status().ready).toBe(true), { timeout: 2_000 });
    expect(calls).toBeGreaterThan(0);
    expect(writer.status().processed).toBeGreaterThan(0);

    await writer.stop();
    expect(store.getMeta("last_scan_at")).toBeDefined();
  });
});
