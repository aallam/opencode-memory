import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { openStore, type Store } from "../src/index/store";
import { search } from "../src/search/query";

const dirs: string[] = [];
const stores: Store[] = [];

async function newStore(options: { fts5?: boolean } = {}): Promise<Store> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-search-"));
  dirs.push(dir);
  const opened = await openStore(join(dir, "index.db"), options);
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.reason);
  stores.push(opened.store);
  return opened.store;
}

function seedSession(
  store: Store,
  session: string,
  project = "/Users/fixture",
  title = "Fixture session",
  parentId?: string,
) {
  store.upsertSession({
    id: `opencode:${session}`,
    sourceId: "seed",
    harness: "opencode",
    externalId: session,
    parentId,
    project,
    directory: project,
    title,
    createdMs: 1_000,
    updatedMs: 2_000,
  });
}

let sequence = 0;
function seedTurn(
  store: Store,
  input: {
    session: string;
    text: string;
    project?: string;
    timeMs?: number;
    role?: string;
    kind?: string;
    toolName?: string;
  },
) {
  seedSession(store, input.session, input.project);
  sequence += 1;
  store.upsertTurns([
    {
      id: `turn:${sequence}`,
      sourceId: "seed",
      sessionId: `opencode:${input.session}`,
      harness: "opencode",
      seq: sequence,
      role: input.role ?? "user",
      kind: input.kind ?? "message",
      toolName: input.toolName,
      timeMs: input.timeMs ?? Date.now(),
      text: input.text,
      project: input.project ?? "/Users/fixture",
      directory: input.project ?? "/Users/fixture",
      hash: "hash",
    },
  ]);
  return `turn:${sequence}`;
}

function seedDoc(
  store: Store,
  input: {
    title: string;
    body: string;
    project?: string;
    description?: string;
  },
) {
  sequence += 1;
  const id = `doc:${sequence}`;
  store.upsertDocs([
    {
      id,
      sourceId: "seed",
      harness: "claude",
      kind: "memory-page",
      title: input.title,
      description: input.description,
      body: input.body,
      project: input.project ?? "/Users/fixture",
      sourcePath: `/memory/${id}.md`,
      sourceLine: 1,
      updatedMs: Date.now(),
      hash: "hash",
    },
  ]);
  return id;
}

afterEach(async () => {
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

describe("search", () => {
  test("smart search finds an identifier", async () => {
    const store = await newStore();
    const id = seedTurn(store, { session: "sa", text: "ECONNREFUSED retry with backoff" });

    const response = await search(store, { query: "econnrefused" });

    expect(response.results.map((hit) => hit.id)).toContain(id);
  });

  test("literal search requires the exact phrase", async () => {
    const store = await newStore();
    const phrase = seedTurn(store, { session: "sa", text: "rate limit" });
    seedTurn(store, { session: "sa", text: "rate-limit" });

    const response = await search(store, { query: "rate limit", match: "literal" });

    expect(response.results.map((hit) => hit.id)).toEqual([phrase]);
  });

  test("project scope excludes other projects", async () => {
    const store = await newStore();
    const inside = seedTurn(store, {
      session: "sa",
      text: "cache policy",
      project: "/Users/a",
    });
    seedTurn(store, { session: "sb", text: "cache policy", project: "/Users/b" });

    const response = await search(store, {
      query: "cache",
      scope: "project",
      project: "/Users/a",
    });

    expect(response.results.map((hit) => hit.id)).toEqual([inside]);
  });

  test("time bounds filter old turns", async () => {
    const store = await newStore();
    const old = seedTurn(store, {
      session: "sa",
      text: "retry old",
      timeMs: Date.now() - 10 * 86_400_000,
    });
    const recent = seedTurn(store, { session: "sa", text: "retry recent", timeMs: Date.now() });

    const response = await search(store, { query: "retry", since: "7d" });

    expect(response.results.map((hit) => hit.id)).toEqual([recent]);
    expect(response.results.map((hit) => hit.id)).not.toContain(old);
  });

  test("session grouping reports the hit count", async () => {
    const store = await newStore();
    seedTurn(store, { session: "sa", text: "retry one" });
    seedTurn(store, { session: "sa", text: "retry two" });
    seedTurn(store, { session: "sa", text: "retry three" });

    const response = await search(store, { query: "retry", group: "session" });

    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.hitCount).toBe(3);
    expect(response.results[0]?.sessionID).toBe("opencode:sa");
  });

  test("cursor paginates without duplicates", async () => {
    const store = await newStore();
    for (let index = 0; index < 25; index += 1) {
      seedTurn(store, { session: "sa", text: `item ${index}` });
    }

    const ids = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const response = await search(store, { query: "item", limit: 10, cursor });
      for (const hit of response.results) ids.add(hit.id);
      cursor = response.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);

    expect(ids.size).toBe(25);
  });

  test("cursor rejects a changed query", async () => {
    const store = await newStore();
    seedTurn(store, { session: "sa", text: "retry item" });
    seedTurn(store, { session: "sa", text: "retry another" });
    const first = await search(store, { query: "retry", limit: 1 });
    expect(first.nextCursor).toBeDefined();

    await expect(search(store, { query: "different", cursor: first.nextCursor })).rejects.toThrow(
      "cursor does not match",
    );
  });

  test("regex requires a scoped search", async () => {
    const store = await newStore();
    seedTurn(store, { session: "sa", text: "ECONNREFUSED retry" });

    await expect(
      search(store, { query: "ECONN.*ED", match: "regex", scope: "global" }),
    ).rejects.toThrow("regex search requires");

    const response = await search(store, {
      query: "ECONN.*ED",
      match: "regex",
      scope: "project",
      project: "/Users/fixture",
    });
    expect(response.results).toHaveLength(1);
  });

  test("falls back to substring search without FTS5", async () => {
    const store = await newStore({ fts5: false });
    seedTurn(store, { session: "sa", text: "retry without fts" });

    const response = await search(store, {
      query: "retry",
      scope: "project",
      project: "/Users/fixture",
    });

    expect(response.results).toHaveLength(1);
    expect(response.coverage.degraded).toBe("fts5-unavailable");
  });

  test("empty queries return recent records", async () => {
    const store = await newStore();
    seedTurn(store, { session: "sa", text: "first" });
    seedTurn(store, { session: "sa", text: "second" });

    const response = await search(store, {
      query: "",
      scope: "project",
      project: "/Users/fixture",
    });

    expect(response.results).toHaveLength(2);
  });

  test("searches docs with source paths", async () => {
    const store = await newStore();
    const id = seedDoc(store, {
      title: "Retry policy",
      description: "How retries work",
      body: "Retry with backoff",
    });

    const response = await search(store, { query: "retry", layer: "docs" });

    expect(response.results[0]).toMatchObject({
      id,
      layer: "doc",
      title: "Retry policy",
      source: { path: `/memory/${id}.md`, line: 1 },
    });
  });

  test("excludes the current session by default", async () => {
    const store = await newStore();
    const current = seedTurn(store, { session: "current", text: "retry current" });
    const other = seedTurn(store, { session: "other", text: "retry other" });

    const response = await search(
      store,
      { query: "retry", scope: "global" },
      { sessionID: "current" },
    );

    expect(response.results.map((hit) => hit.id)).toEqual([other]);
    expect(response.results.map((hit) => hit.id)).not.toContain(current);
  });
});
