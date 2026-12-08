import { afterEach, describe, expect, test } from "vitest";
import { resolveEvidence } from "../src/search/evidence";
import {
  openFixture,
  seedDoc,
  seedEvidence,
  seedSession,
  seedTurn,
  type Fixture,
} from "./support/store";

const fixtures: Fixture[] = [];

async function fixture(): Promise<Fixture> {
  const opened = await openFixture();
  fixtures.push(opened);
  return opened;
}

afterEach(async () => {
  for (const opened of fixtures.splice(0)) await opened.close();
});

describe("resolveEvidence", () => {
  test("marks a Claude origin session as session-indexed", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "claude:origin-1", harness: "claude" });
    const docId = seedDoc(store, {
      harness: "claude",
      kind: "memory-page",
      title: "Retry policy",
      body: "Retry with backoff",
      citation: { originSessionId: "origin-1" },
    });
    seedEvidence(store, { docId, harness: "claude", sessionId: "claude:origin-1" });

    const resolved = resolveEvidence(store, docId);

    expect(resolved.evidenceStatus).toBe("available");
    expect(resolved.evidence).toEqual([
      expect.objectContaining({
        harness: "claude",
        sessionID: "claude:origin-1",
        status: "session-indexed",
      }),
    ]);
  });

  test("marks an exact turn as indexed", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "claude:origin-2", harness: "claude" });
    const turnId = seedTurn(store, {
      sessionId: "claude:origin-2",
      harness: "claude",
      text: "The retry policy",
    });
    const docId = seedDoc(store, {
      harness: "claude",
      kind: "memory-page",
      title: "Retry policy",
      body: "Retry with backoff",
    });
    seedEvidence(store, {
      docId,
      harness: "claude",
      sessionId: "claude:origin-2",
      turnId,
    });

    const resolved = resolveEvidence(store, docId);

    expect(resolved.evidence[0]).toMatchObject({ status: "indexed", turnID: turnId });
  });

  test("marks a Codex rollout thread as session-indexed", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "codex:thread-1", harness: "codex" });
    const docId = seedDoc(store, {
      harness: "codex",
      kind: "memory-group",
      title: "Retry work",
      body: "Task group",
    });
    seedEvidence(store, {
      docId,
      harness: "codex",
      sessionId: "codex:thread-1",
      sourcePath: "/rollouts/rollout-1.jsonl",
      label: "rollout summary",
    });

    const resolved = resolveEvidence(store, docId);

    expect(resolved.evidenceStatus).toBe("available");
    expect(resolved.evidence[0]).toMatchObject({
      sessionID: "codex:thread-1",
      sourcePath: "/rollouts/rollout-1.jsonl",
      status: "session-indexed",
    });
  });

  test("marks unindexed evidence as partial", async () => {
    const { store } = await fixture();
    const docId = seedDoc(store, {
      harness: "claude",
      kind: "memory-page",
      title: "Retry policy",
      body: "Retry with backoff",
    });
    seedEvidence(store, { docId, harness: "claude", sessionId: "claude:missing" });

    const resolved = resolveEvidence(store, docId);

    expect(resolved.evidenceStatus).toBe("partial");
    expect(resolved.evidence[0]).toMatchObject({ status: "not-indexed" });
  });

  test("marks a missing turn without a session as not-indexed", async () => {
    const { store } = await fixture();
    const docId = seedDoc(store, {
      harness: "claude",
      kind: "memory-page",
      title: "Retry policy",
      body: "Retry with backoff",
    });
    seedEvidence(store, { docId, harness: "claude", turnId: "claude:missing-turn" });

    const resolved = resolveEvidence(store, docId);

    expect(resolved.evidenceStatus).toBe("partial");
    expect(resolved.evidence[0]).toMatchObject({ status: "not-indexed" });
  });

  test("returns related page pointers for a Claude memory index", async () => {
    const { store } = await fixture();
    const pageId = seedDoc(store, {
      id: "doc:claude:slug:page.md",
      harness: "claude",
      kind: "memory-page",
      title: "Page title",
      body: "Page body",
    });
    const indexId = seedDoc(store, {
      harness: "claude",
      kind: "memory-index",
      title: "Memory index",
      body: "[Page](page.md)",
      citation: { pageIDs: [pageId] },
    });

    const resolved = resolveEvidence(store, indexId);

    expect(resolved.related).toEqual([{ id: pageId, title: "Page title" }]);
    expect(JSON.stringify(resolved.related)).not.toContain("Page body");
  });

  test("adds reverse evidence from a Codex memory citation", async () => {
    const { store } = await fixture();
    seedSession(store, { id: "codex:thread-2", harness: "codex" });
    const turnId = seedTurn(store, {
      sessionId: "codex:thread-2",
      harness: "codex",
      role: "assistant",
      text: "I used MEMORY.md",
      citation: { memoryCitation: { entries: [{ path: "MEMORY.md", line: 12 }] } },
    });
    const docId = seedDoc(store, {
      harness: "codex",
      kind: "memory-group",
      title: "Retry work",
      body: Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"),
      sourcePath: "/home/.codex/memories/MEMORY.md",
      sourceLine: 1,
    });

    const resolved = resolveEvidence(store, docId);

    expect(resolved.evidenceStatus).toBe("available");
    expect(resolved.evidence).toEqual([
      expect.objectContaining({
        harness: "codex",
        sessionID: "codex:thread-2",
        turnID: turnId,
        line: 12,
        label: "memory citation",
        status: "indexed",
      }),
    ]);
  });
});
