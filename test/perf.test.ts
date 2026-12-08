import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, describe, expect, test } from "vitest";
import {
  openStore,
  type DocRow,
  type SessionRow,
  type Store,
  type TurnRow,
} from "../src/index/store";
import { parseOptions } from "../src/options";
import { memoryRecallTool } from "../src/tools/recall";
import type { ToolDeps } from "../src/tools/shared";
import type { ToolContext } from "@opencode/plugin/promise/tool";

const enabled = process.env.PERF === "1";
const dirs: string[] = [];
const stores: Store[] = [];

async function newStore(): Promise<Store> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-perf-"));
  dirs.push(dir);
  const opened = await openStore(join(dir, "index.db"));
  if (!opened.ok) throw new Error(opened.reason);
  stores.push(opened.store);
  return opened.store;
}

afterAll(async () => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // Already closed.
    }
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function context(): ToolContext {
  return {
    sessionID: "ses_perf",
    agent: "build",
    messageID: "msg_perf",
    id: "call_perf",
    signal: new AbortController().signal,
    progress: async () => undefined,
  } as unknown as ToolContext;
}

describe.skipIf(!enabled)("performance smoke", () => {
  test("indexes and searches a synthetic corpus within budget", async () => {
    const store = await newStore();
    const beforeRss = process.memoryUsage().rss;
    const started = performance.now();

    const sessions: SessionRow[] = Array.from({ length: 100 }, (_, index) => ({
      id: `opencode:perf-${index}`,
      sourceId: "perf",
      harness: "opencode",
      externalId: `perf-${index}`,
      project: "/Users/fixture",
      directory: "/Users/fixture",
      title: `Session ${index}`,
      createdMs: index,
      updatedMs: index + 1,
    }));
    for (const session of sessions) store.upsertSession(session);

    const turns: TurnRow[] = Array.from({ length: 10_000 }, (_, index) => ({
      id: `turn:perf:${index}`,
      sourceId: "perf",
      sessionId: sessions[index % sessions.length]?.id ?? "opencode:perf-0",
      harness: "opencode",
      seq: index,
      role: index % 2 === 0 ? "user" : "assistant",
      kind: "message",
      timeMs: index,
      text: `needle record ${index} ${"context ".repeat(20)}`,
      project: "/Users/fixture",
      directory: "/Users/fixture",
      hash: "hash",
    }));
    for (let index = 0; index < turns.length; index += 500) {
      store.upsertTurns(turns.slice(index, index + 500));
    }

    const docs: DocRow[] = Array.from({ length: 1_000 }, (_, index) => ({
      id: `doc:perf:${index}`,
      sourceId: "perf",
      harness: "claude",
      kind: "memory-page",
      title: `Memory ${index}`,
      description: `needle description ${index}`,
      body: `needle body ${index}`,
      project: "/Users/fixture",
      sourcePath: `/memory/${index}.md`,
      sourceLine: 1,
      updatedMs: index,
      hash: "hash",
    }));
    for (let index = 0; index < docs.length; index += 100) {
      store.upsertDocs(docs.slice(index, index + 100));
    }

    const indexedMs = performance.now() - started;

    const deps: ToolDeps = {
      store,
      options: parseOptions({}).options,
      opencodeDbPath: "/nonexistent/opencode.db",
      project: "/Users/fixture",
      directory: "/Users/fixture",
      index: () => ({ ready: true, indexing: false }),
      isChildSession: async () => false,
    };
    const tool = memoryRecallTool(deps);
    const callContext = context();
    const query = {
      query: "needle",
      scope: "project" as const,
      project: "/Users/fixture",
      limit: 10,
    };

    for (let index = 0; index < 5; index += 1) {
      await tool.execute(query as never, callContext);
    }

    const latencies: number[] = [];
    for (let index = 0; index < 50; index += 1) {
      const queryStarted = performance.now();
      await tool.execute(query as never, callContext);
      latencies.push(performance.now() - queryStarted);
    }
    const medianLatency = median(latencies);
    const rssDelta = process.memoryUsage().rss - beforeRss;

    console.info(
      `perf: indexedMs=${indexedMs.toFixed(1)} rssDeltaMiB=${(rssDelta / 1024 / 1024).toFixed(1)} medianRecallMs=${medianLatency.toFixed(1)}`,
    );

    expect(indexedMs).toBeLessThan(30_000);
    expect(medianLatency).toBeLessThan(500);
    expect(rssDelta).toBeLessThan(150 * 1024 * 1024);
  }, 60_000);
});
