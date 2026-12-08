import { appendFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  createClaudeTranscriptAdapter,
  discoverClaudeTranscripts,
  parseClaudeTranscript,
} from "../src/adapters/claude";
import type { Adapter, ParseBatch, SourceRef } from "../src/adapters/types";
import { claudeProjectSlug } from "../src/paths";

const fixtureRoot = fileURLToPath(new URL("./fixtures/claude-transcript/", import.meta.url));
const dirs: string[] = [];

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

async function parseSource(source: SourceRef): Promise<ParseBatch[]> {
  const batches: ParseBatch[] = [];
  for await (const batch of parseClaudeTranscript(source)) batches.push(batch);
  return batches;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Claude transcript adapter", () => {
  test("discovers top-level and subagent transcripts", async () => {
    const adapter = createClaudeTranscriptAdapter({ root: fixtureRoot });
    const { sources } = await collect(adapter);
    const paths = sources.map((source) => source.path);

    expect(sources).toHaveLength(3);
    expect(paths.some((path) => path.endsWith("session-1.jsonl"))).toBe(true);
    expect(paths.some((path) => path.endsWith("agent-child.jsonl"))).toBe(true);
    expect(paths.some((path) => path.endsWith("session-2.jsonl"))).toBe(true);
  });

  test("indexes tool use, tool results and reasoning", async () => {
    const sources = (await discoverClaudeTranscripts(fixtureRoot)).sources;
    const source = sources.find((item) => item.path.endsWith("session-1.jsonl"));
    expect(source).toBeDefined();
    if (!source) return;

    const batches = await parseSource(source);
    const turns = batches.flatMap((batch) => batch.turns);
    const session = batches[0]?.sessions[0];

    expect(session).toMatchObject({
      id: "claude:session-1",
      project: "/Users/fixture",
      title: "Please read the file",
    });
    expect(turns.find((turn) => turn.role === "user" && turn.kind === "message")?.text).toBe(
      "Please read the file",
    );
    expect(turns.find((turn) => turn.kind === "reasoning")?.text).toContain("wants the file");

    const tool = turns.find((turn) => turn.kind === "tool");
    expect(tool).toMatchObject({ toolName: "read" });
    expect(tool?.text).toContain("file.txt");

    const output = turns.find((turn) => turn.kind === "tool-output");
    expect(output).toMatchObject({ toolName: "read" });
    expect(output?.text).toContain("hello from the file");

    expect(turns.find((turn) => turn.kind === "summary")?.text).toBe("The file said hello.");
  });

  test("links a subagent transcript to its parent session", async () => {
    const sources = (await discoverClaudeTranscripts(fixtureRoot)).sources;
    const source = sources.find((item) => item.path.endsWith("agent-child.jsonl"));
    expect(source).toBeDefined();
    if (!source) return;

    const batches = await parseSource(source);
    const session = batches[0]?.sessions[0];
    expect(session).toMatchObject({
      id: "claude:session-1:child-1",
      parentId: "claude:session-1",
    });
    expect(batches[0]?.turns[0]?.sessionId).toBe("claude:session-1:child-1");
  });

  test("does not consume an incomplete final line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-transcript-"));
    dirs.push(dir);
    const path = join(dir, "partial.jsonl");
    const first = JSON.stringify({
      type: "user",
      sessionId: "partial",
      uuid: "p1",
      timestamp: "2026-01-02T03:00:00.000Z",
      cwd: "/Users/fixture",
      message: { role: "user", content: "first" },
    });
    const second = JSON.stringify({
      type: "assistant",
      sessionId: "partial",
      uuid: "p2",
      timestamp: "2026-01-02T03:00:01.000Z",
      cwd: "/Users/fixture",
      message: { role: "assistant", content: [{ type: "text", text: "second" }] },
    });
    await writeFile(path, `${first}\n${second}`, "utf8");

    const source: SourceRef = {
      id: "claude-jsonl:partial",
      harness: "claude",
      kind: "claude-jsonl",
      path,
      mtimeMs: 1,
      size: (await stat(path)).size,
      checkpoint: {},
    };
    const firstBatches = await parseSource(source);
    const firstTurns = firstBatches.flatMap((batch) => batch.turns);
    const checkpoint = firstBatches.at(-1)?.checkpoint;
    expect(firstTurns).toHaveLength(1);
    expect(firstTurns[0]?.text).toBe("first");
    expect(checkpoint?.byteOffset).toBe(Buffer.byteLength(first, "utf8") + 1);

    await appendFile(path, "\n", "utf8");
    const nextSource: SourceRef = {
      ...source,
      size: (await stat(path)).size,
      checkpoint: checkpoint ?? {},
    };
    const nextBatches = await parseSource(nextSource);
    const nextTurns = nextBatches.flatMap((batch) => batch.turns);
    expect(nextTurns).toHaveLength(1);
    expect(nextTurns[0]?.text).toBe("second");
  });

  test("uses cwd over the decoded project slug", async () => {
    const sources = (await discoverClaudeTranscripts(fixtureRoot)).sources;
    const source = sources.find((item) => item.path.includes("-lossy-path"));
    expect(source).toBeDefined();
    if (!source) return;

    const batches = await parseSource(source);
    expect(batches[0]?.sessions[0]?.project).toBe("/Users/fixture");
  });

  test("matches the Claude project slug for a directory", () => {
    expect(claudeProjectSlug("/Users/fixture")).toBe("-Users-fixture");
  });
});
