import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { createClaudeMemoryAdapter } from "../src/adapters/claude";
import type { Adapter, ParseBatch } from "../src/adapters/types";
import { normalizeProject } from "../src/paths";

const fixtureRoot = fileURLToPath(new URL("./fixtures/claude-memory/", import.meta.url));

async function collect(adapter: Adapter): Promise<{
  sources: Awaited<ReturnType<Adapter["discover"]>>;
  batches: ParseBatch[];
}> {
  const sources = await adapter.discover();
  const batches: ParseBatch[] = [];
  for (const source of sources) {
    for await (const batch of adapter.parse(source)) batches.push(batch);
  }
  return { sources, batches };
}

describe("Claude memory adapter", () => {
  test("discovers the index and every memory page", async () => {
    const adapter = createClaudeMemoryAdapter({ root: fixtureRoot });
    const { sources } = await collect(adapter);

    expect(sources).toHaveLength(4);
    expect(sources.map((source) => source.kind)).toEqual([
      "claude-memory",
      "claude-memory",
      "claude-memory",
      "claude-memory",
    ]);
    expect(sources.some((source) => source.path.endsWith("sub/nested.md"))).toBe(true);
  });

  test("parses pages, frontmatter and the linked index", async () => {
    const adapter = createClaudeMemoryAdapter({ root: fixtureRoot });
    const { batches } = await collect(adapter);
    const docs = batches.flatMap((batch) => batch.docs);

    expect(docs).toHaveLength(4);
    expect(docs.some((doc) => doc.id.endsWith(":sub/nested.md"))).toBe(true);
    const retry = docs.find((doc) => doc.id.endsWith(":retry.md"));
    expect(retry).toMatchObject({
      kind: "memory-page",
      title: "retry-policy",
      description: "How retries work",
      project: normalizeProject("/Users/fixture"),
    });
    expect(retry?.citation).toMatchObject({
      originSessionId: "session-1",
      type: "project",
      projectSlug: "-Users-fixture",
    });

    const index = docs.find((doc) => doc.kind === "memory-index");
    expect(index?.citation?.pageIDs).toEqual(
      expect.arrayContaining([
        "doc:claude:-Users-fixture:retry.md",
        "doc:claude:-Users-fixture:testing.md",
      ]),
    );
  });

  test("emits origin-session evidence for pages that have one", async () => {
    const adapter = createClaudeMemoryAdapter({ root: fixtureRoot });
    const { batches } = await collect(adapter);
    const evidence = batches.flatMap((batch) => batch.evidence);

    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({
      harness: "claude",
      sessionId: "claude:session-1",
      label: "origin session",
    });
    expect(evidence[0]?.docId.endsWith(":retry.md")).toBe(true);
  });
});
