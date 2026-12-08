import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { Store } from "../src/index/store";
import { parseOptions } from "../src/options";
import { claudeProjectSlug } from "../src/paths";
import { openSqlite } from "../src/runtime/sqlite";
import { memoryContextTool } from "../src/tools/recall-context";
import { memoryGetTool } from "../src/tools/recall-get";
import { memoryMessagesTool } from "../src/tools/recall-messages";
import { memoryProjectTool } from "../src/tools/recall-project";
import { memoryRecallTool } from "../src/tools/recall";
import { memorySessionsTool } from "../src/tools/recall-sessions";
import { memorySourcesTool } from "../src/tools/recall-sources";
import type { ToolDeps } from "../src/tools/shared";
import { createOpencodeDb } from "./fixtures/opencode-db";
import {
  openFixture,
  seedDoc,
  seedEvidence,
  seedSession,
  seedSource,
  seedTurn,
  type Fixture,
} from "./support/store";
import type { Info, ToolContext } from "@opencode/plugin/promise/tool";

const fixtures: Fixture[] = [];
const options = parseOptions({}).options;

async function fixture(): Promise<Fixture> {
  const opened = await openFixture();
  fixtures.push(opened);
  return opened;
}

afterEach(async () => {
  for (const opened of fixtures.splice(0)) await opened.close();
});

function deps(store: Store, overrides: Partial<ToolDeps> = {}): ToolDeps {
  return {
    store,
    options,
    opencodeDbPath: "/nonexistent/opencode.db",
    project: "/Users/fixture",
    directory: "/Users/fixture",
    index: () => ({ ready: true, indexing: false, lastScanAt: 5_000 }),
    isChildSession: async () => false,
    ...overrides,
  };
}

function toolContext(sessionID = "ses_primary"): ToolContext {
  return {
    sessionID,
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    signal: new AbortController().signal,
    progress: async () => undefined,
  } as unknown as ToolContext;
}

async function run(
  tool: Info,
  input: unknown,
  context: ToolContext = toolContext(),
): Promise<Record<string, unknown>> {
  const result = await tool.execute(input as never, context);
  const content = typeof result.content === "string" ? result.content : "";
  return JSON.parse(content) as Record<string, unknown>;
}

describe("memory tools", () => {
  test("memory_recall returns ranked JSON with coverage", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "opencode:other" });
    seedTurn(store, {
      sessionId: "opencode:other",
      text: "ECONNREFUSED retry with backoff",
    });

    const body = await run(memoryRecallTool(deps(store)), {
      query: "ECONNREFUSED",
      excludeCurrentSession: false,
    });

    expect(body.ok).toBe(true);
    expect(Array.isArray(body.results)).toBe(true);
    expect(body.results).toHaveLength(1);
    expect(body.coverage).toMatchObject({
      index: { ready: true, indexing: false },
      searched: { turns: 1, docs: 0 },
    });
  });

  test("memory_recall follows a continuation without duplicates", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "opencode:other" });
    for (let index = 0; index < 25; index += 1) {
      seedTurn(store, {
        sessionId: "opencode:other",
        text: `item ${index}`,
        role: index % 3 === 1 ? "user" : "assistant",
        kind: index % 3 === 2 ? "tool-output" : "message",
        ...(index % 3 === 2 ? { toolName: "read" } : {}),
      });
    }

    const ids = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const body = await run(memoryRecallTool(deps(store)), {
        query: "item",
        limit: 10,
        excludeCurrentSession: false,
        ...(cursor ? { cursor } : {}),
      });
      for (const result of body.results as { id: string }[]) ids.add(result.id);
      cursor = typeof body.continuation === "string" ? body.continuation : undefined;
      pages += 1;
    } while (cursor && pages < 10);

    expect(ids.size).toBe(25);
  });

  test("memory_recall returns a structured error when the store is unavailable", async () => {
    const tool = memoryRecallTool({
      ...deps(undefined as unknown as Store),
      store: undefined,
      storeError: "cannot open store",
    });

    const body = await run(tool, { query: "anything" });

    expect(body).toEqual({ ok: false, error: "cannot open store" });
  });

  test("child sessions receive a structured rejection", async () => {
    const { store } = await fixture();
    const body = await run(memoryRecallTool(deps(store, { isChildSession: async () => true })), {
      query: "anything",
    });

    expect(body).toEqual({
      ok: false,
      error: "memory tools are only available to the primary session",
    });
  });

  test("memory_get returns a document with evidence and related pages", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "claude:origin-1", harness: "claude" });
    const pageId = seedDoc(store, {
      id: "doc:claude:slug:page.md",
      harness: "claude",
      kind: "memory-page",
      title: "Page title",
      body: "The full page body",
    });
    seedEvidence(store, { docId: pageId, harness: "claude", sessionId: "claude:origin-1" });
    const indexId = seedDoc(store, {
      harness: "claude",
      kind: "memory-index",
      title: "Memory index",
      body: "[Page](page.md)",
      citation: { pageIDs: [pageId] },
    });

    const body = await run(memoryGetTool(deps(store)), { id: indexId });

    expect(body.ok).toBe(true);
    expect(body.evidenceStatus).toBe("none");
    expect(body.related).toEqual([{ id: pageId, title: "Page title" }]);
  });

  test("memory_get resolves Claude origin evidence", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "claude:origin-9", harness: "claude" });
    const pageId = seedDoc(store, {
      id: "doc:claude:slug:origin.md",
      harness: "claude",
      kind: "memory-page",
      title: "Origin page",
      body: "Origin body",
    });
    seedEvidence(store, { docId: pageId, harness: "claude", sessionId: "claude:origin-9" });

    const body = await run(memoryGetTool(deps(store)), { id: pageId });

    expect(body.evidenceStatus).toBe("available");
    expect(body.evidence).toEqual([
      expect.objectContaining({
        sessionID: "claude:origin-9",
        status: "session-indexed",
      }),
    ]);
  });

  test("memory_get resolves Codex rollout evidence", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "codex:thread-9", harness: "codex" });
    const groupId = seedDoc(store, {
      harness: "codex",
      kind: "memory-group",
      title: "Codex group",
      body: "Group body",
    });
    seedEvidence(store, {
      docId: groupId,
      harness: "codex",
      sessionId: "codex:thread-9",
      sourcePath: "/rollouts/rollout-9.jsonl",
      label: "rollout summary",
    });

    const body = await run(memoryGetTool(deps(store)), { id: groupId });

    expect(body.evidenceStatus).toBe("available");
    expect(body.evidence).toEqual([
      expect.objectContaining({
        sessionID: "codex:thread-9",
        sourcePath: "/rollouts/rollout-9.jsonl",
        status: "session-indexed",
      }),
    ]);
  });

  test("memory_get marks unindexed evidence as partial", async () => {
    const { store } = await fixture();
    const pageId = seedDoc(store, {
      harness: "claude",
      kind: "memory-page",
      title: "Missing origin",
      body: "Origin body",
    });
    seedEvidence(store, { docId: pageId, harness: "claude", sessionId: "claude:missing" });

    const body = await run(memoryGetTool(deps(store)), { id: pageId });

    expect(body.evidenceStatus).toBe("partial");
    expect(body.evidence).toEqual([expect.objectContaining({ status: "not-indexed" })]);
  });

  test("memory_get bounds large citations to the result budget", async () => {
    const { store } = await fixture();
    const id = seedDoc(store, {
      title: "Huge index",
      body: "x".repeat(50_000),
      citation: { pageIDs: Array.from({ length: 500 }, (_, index) => `doc:page-${index}`) },
    });

    const body = await run(memoryGetTool(deps(store)), { id, maxChars: 40_000 });
    const record = body.record as {
      citation: { pageIDs?: unknown[]; pageIDsOmitted?: number };
    };

    expect(record.citation.pageIDs).toHaveLength(200);
    expect(record.citation.pageIDsOmitted).toBe(300);
    expect(Buffer.byteLength(JSON.stringify(body), "utf8")).toBeLessThanOrEqual(40 * 1024);

    const recall = await run(memoryRecallTool(deps(store)), {
      query: "Huge",
      layer: "docs",
      limit: 10,
    });
    expect(recall.ok).toBe(true);
    expect((recall.results as unknown[]).length).toBe(1);
  });

  test("memory_get paginates an oversized record", async () => {
    const { store } = await fixture();
    const id = seedDoc(store, {
      title: "Long page",
      body: "x".repeat(2500),
    });

    const first = await run(memoryGetTool(deps(store)), { id, maxChars: 1000 });
    expect((first.record as { text: string }).text).toHaveLength(1000);
    expect(first.continuation).toBe(1000);

    const second = await run(memoryGetTool(deps(store)), {
      id,
      maxChars: 1000,
      offset: 1000,
    });
    expect((second.record as { text: string }).text).toHaveLength(1000);
    expect(second.continuation).toBe(2000);
  });

  test("memory_context accepts a session-only request", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "opencode:ctx" });
    for (let index = 1; index <= 4; index += 1) {
      seedTurn(store, { sessionId: "opencode:ctx", text: `turn ${index}`, seq: index });
    }

    const body = await run(memoryContextTool(deps(store)), {
      sessionID: "ctx",
      window: 2,
    });

    expect(body.center).toBeNull();
    expect((body.turns as { text: string }[]).map((turn) => turn.text)).toEqual([
      "turn 1",
      "turn 2",
    ]);
    expect(body.hasMoreBefore).toBe(false);
    expect(body.hasMoreAfter).toBe(true);
  });

  test("memory_context resolves a center turn by message id", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "opencode:ctx2" });
    seedTurn(store, {
      id: "opencode:ctx2:m1",
      sessionId: "opencode:ctx2",
      text: "one",
      seq: 1,
      citation: { messageID: "m1" },
    });
    seedTurn(store, {
      id: "opencode:ctx2:m2",
      sessionId: "opencode:ctx2",
      text: "two",
      seq: 2,
      citation: { messageID: "m2" },
    });
    seedTurn(store, {
      id: "opencode:ctx2:m3",
      sessionId: "opencode:ctx2",
      text: "three",
      seq: 3,
      citation: { messageID: "m3" },
    });

    const body = await run(memoryContextTool(deps(store)), {
      sessionID: "ctx2",
      messageID: "m2",
      window: 1,
    });

    expect(body.center).toBe("opencode:ctx2:m2");
    expect((body.turns as { text: string }[]).map((turn) => turn.text)).toEqual([
      "one",
      "two",
      "three",
    ]);
  });

  test("memory_messages pages and filters without duplicates", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "opencode:messages" });
    for (let index = 1; index <= 5; index += 1) {
      seedTurn(store, {
        id: `opencode:messages:${index}`,
        sessionId: "opencode:messages",
        text: `message ${index}`,
        seq: index,
        role: index % 2 === 0 ? "assistant" : "user",
      });
    }

    const first = await run(memoryMessagesTool(deps(store)), {
      sessionID: "messages",
      limit: 2,
      order: "newest",
    });
    expect((first.turns as unknown[]).length).toBe(2);
    expect(first.nextCursor).toBeDefined();

    const second = await run(memoryMessagesTool(deps(store)), {
      sessionID: "messages",
      limit: 5,
      order: "newest",
      cursor: first.nextCursor,
    });
    const ids = [...(first.turns as { id: string }[]), ...(second.turns as { id: string }[])].map(
      (turn) => turn.id,
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(5);

    const filtered = await run(memoryMessagesTool(deps(store)), {
      sessionID: "messages",
      role: "assistant",
      limit: 10,
    });
    expect((filtered.turns as { role: string }[]).every((turn) => turn.role === "assistant")).toBe(
      true,
    );
  });

  test("memory_sessions lists sessions without content", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "opencode:listed", title: "Listed session", turnCount: 2 });
    seedDoc(store, { title: "Secret", body: "secret body", project: "/Users/other" });

    const body = await run(memorySessionsTool(deps(store)), {});
    const sessions = body.sessions as { id: string; title: string }[];

    expect(sessions.some((session) => session.id === "opencode:listed")).toBe(true);
    expect(JSON.stringify(body)).not.toContain("secret body");
  });

  test("memory_sources reports metadata and counts", async () => {
    const { store } = await fixture();
    seedSource(store, { id: "source:1", path: "/fixture/source.md" });
    seedDoc(store, { sourceId: "source:1", title: "Doc", body: "secret body" });

    const body = await run(memorySourcesTool(deps(store)), {});
    const sources = body.sources as { id: string; docs: number; path: string }[];

    expect(body.storePath).toBe(store.path);
    expect(sources[0]).toMatchObject({ id: "source:1", docs: 1, path: "/fixture/source.md" });
    expect(JSON.stringify(body)).not.toContain("secret body");
  });

  test("memory_project merges and deduplicates across harnesses", async () => {
    const { store } = await fixture();
    const pageId = seedDoc(store, {
      id: "doc:claude:slug:page.md",
      harness: "claude",
      kind: "memory-page",
      title: "Shared title",
      description: "Shared description",
      body: "Page body",
    });
    seedDoc(store, {
      harness: "claude",
      kind: "memory-index",
      title: "Memory index",
      body: "[Page](page.md)",
      citation: { pageIDs: [pageId] },
    });
    seedDoc(store, {
      harness: "codex",
      kind: "memory-thread",
      title: "Shared title",
      description: "Shared description",
      body: "Thread body",
    });

    const body = await run(memoryProjectTool(deps(store)), { project: "/Users/fixture" });
    const items = body.memoryIndex as {
      id: string;
      kind: string;
      alsoIn?: { id: string; harness: string }[];
    }[];

    expect(items.some((item) => item.id === pageId && item.kind === "memory-page")).toBe(true);
    expect(items.find((item) => item.id === pageId)?.alsoIn?.[0]).toMatchObject({
      harness: "codex",
    });
    expect((body.recentMemory as unknown[]).length).toBe(0);
    expect(JSON.stringify(body)).not.toContain("Page body");
    expect(JSON.stringify(body)).not.toContain("Thread body");
  });

  test("memory_project marks stale sources", async () => {
    const { store } = await fixture();
    seedSource(store, {
      id: "source:stale",
      harness: "codex",
      kind: "codex-memory",
      mtimeMs: 3_000,
      lastIndexedMs: 1_000,
    });
    seedDoc(store, {
      sourceId: "source:stale",
      harness: "codex",
      kind: "memory-group",
      title: "Stale group",
      body: "Task group body",
    });

    const body = await run(memoryProjectTool(deps(store)), { project: "/Users/fixture" });
    const groups = body.taskGroups as { id: string; stale: boolean }[];

    expect(groups[0]?.stale).toBe(true);
  });

  test("memory_project includes a Claude page matched by project slug", async () => {
    const { store } = await fixture();
    const pageId = seedDoc(store, {
      id: "doc:claude:slug:orphan.md",
      harness: "claude",
      kind: "memory-page",
      title: "Orphan page",
      body: "Page body",
      project: null,
      citation: { projectSlug: claudeProjectSlug("/Users/fixture") },
    });

    const body = await run(memoryProjectTool(deps(store)), { project: "/Users/fixture" });
    const items = body.memoryIndex as { id: string }[];

    expect(items.map((item) => item.id)).toContain(pageId);
  });

  test("memory_project includes ancestor instruction docs", async () => {
    const { store } = await fixture();
    seedDoc(store, {
      id: "instr:root",
      harness: "shared",
      kind: "instruction",
      title: "Root instructions",
      body: "Root body",
      project: "/Users",
      citation: { scope: "project" },
    });
    seedDoc(store, {
      id: "instr:project",
      harness: "shared",
      kind: "instruction",
      title: "Project instructions",
      body: "Project body",
      project: "/Users/fixture",
      citation: { scope: "project" },
    });
    seedDoc(store, {
      id: "instr:global",
      harness: "shared",
      kind: "instruction",
      title: "Global instructions",
      body: "Global body",
      project: null,
      citation: { scope: "global" },
    });
    seedDoc(store, {
      id: "instr:descendant",
      harness: "shared",
      kind: "instruction",
      title: "Nested instructions",
      body: "Nested body",
      project: "/Users/fixture/pkg",
      citation: { scope: "project" },
    });

    const body = await run(memoryProjectTool(deps(store)), { project: "/Users/fixture" });
    const ids = (body.instructions as { id: string }[]).map((item) => item.id).sort();

    expect(ids).toEqual(["instr:descendant", "instr:global", "instr:project", "instr:root"]);
  });

  test("memory_project orders recent memory by document update time", async () => {
    const { store } = await fixture();
    seedSource(store, {
      id: "source:recent",
      harness: "codex",
      kind: "codex-memory",
      mtimeMs: 5_000,
      lastIndexedMs: 5_000,
    });
    seedDoc(store, {
      id: "thread:old",
      sourceId: "source:recent",
      harness: "codex",
      kind: "memory-thread",
      title: "Old thread",
      body: "Old",
      updatedMs: 1_000,
    });
    seedDoc(store, {
      id: "thread:new",
      sourceId: "source:recent",
      harness: "codex",
      kind: "memory-thread",
      title: "New thread",
      body: "New",
      updatedMs: 2_000,
    });

    const body = await run(memoryProjectTool(deps(store)), { project: "/Users/fixture" });
    const ids = (body.recentMemory as { id: string }[]).map((item) => item.id);

    expect(ids.slice(0, 2)).toEqual(["thread:new", "thread:old"]);
  });

  test("memory_messages treats role all as no filter", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "opencode:all-roles" });
    seedTurn(store, { sessionId: "opencode:all-roles", text: "user turn", role: "user" });
    seedTurn(store, { sessionId: "opencode:all-roles", text: "assistant turn", role: "assistant" });

    const body = await run(memoryMessagesTool(deps(store)), {
      sessionID: "all-roles",
      role: "all",
    });

    expect((body.turns as unknown[]).length).toBe(2);
  });

  test("memory_sessions reads live OpenCode child sessions and applies filters", async () => {
    const { store, dir } = await fixture();
    const dbPath = join(dir, "opencode.db");
    await createOpencodeDb(dbPath);
    const opened = await openSqlite(dbPath);
    if (!opened.ok) throw new Error(opened.reason);
    opened.db.run(
      `INSERT INTO session_v2 (id, parent_id, directory, title, time_created, time_updated, time_archived, agent, model)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["ses_child", "ses_1", "/Users/fixture", "Memory child", 3_000, 4_000, null, null, null],
    );
    opened.db.run(
      `INSERT INTO session_v2 (id, parent_id, directory, title, time_created, time_updated, time_archived, agent, model)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["ses_other", "ses_1", "/Users/fixture", "Other child", 3_000, 4_000, null, null, null],
    );
    opened.db.close();

    const body = await run(
      memorySessionsTool(deps(store, { opencodeDbPath: dbPath })),
      { parentID: "current", search: "memory" },
      toolContext("ses_1"),
    );
    const sessions = body.sessions as { id: string; parentID: string; indexed: boolean }[];

    expect(body.mode).toBe("live");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: "opencode:ses_child",
      parentID: "opencode:ses_1",
      indexed: false,
    });
  });
});
