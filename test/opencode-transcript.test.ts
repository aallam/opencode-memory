import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createOpencodeAdapter, discoverOpencode, parseOpencode } from "../src/adapters/opencode";
import type { Adapter, ParseBatch, SourceRef } from "../src/adapters/types";
import { openSqlite } from "../src/runtime/sqlite";
import { createOpencodeDb } from "./fixtures/opencode-db";

const dirs: string[] = [];

async function newDb(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-opencode-"));
  dirs.push(dir);
  const path = join(dir, "opencode.db");
  await createOpencodeDb(path);
  return path;
}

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
  for await (const batch of parseOpencode(source)) batches.push(batch);
  return batches;
}

function turnsFor(batches: ParseBatch[], sessionId: string) {
  return batches
    .filter((batch) => batch.sessions[0]?.id === sessionId)
    .flatMap((batch) => batch.turns);
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("OpenCode transcript adapter", () => {
  test("discovers the v2 history database", async () => {
    const adapter = createOpencodeAdapter({ dbPath: await newDb() });
    const { sources } = await collect(adapter);

    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ id: "opencode:db", harness: "opencode" });
  });

  test("maps messages and parts into turns", async () => {
    const source = (await discoverOpencode(await newDb())).sources[0];
    expect(source).toBeDefined();
    if (!source) return;

    const batches = await parseSource(source);
    const session = batches.find((batch) => batch.sessions[0]?.id === "opencode:ses_1")
      ?.sessions[0];
    const turns = turnsFor(batches, "opencode:ses_1");

    expect(session).toMatchObject({
      id: "opencode:ses_1",
      project: "/Users/fixture",
      title: "OpenCode fixture",
      metadata: { archived: false, agent: "build", model: "gpt-6" },
    });
    expect(turns.find((turn) => turn.role === "user" && turn.kind === "message")?.text).toBe(
      "hello",
    );
    expect(turns.find((turn) => turn.role === "assistant" && turn.kind === "message")?.text).toBe(
      "hi",
    );
    expect(turns.find((turn) => turn.kind === "reasoning")?.text).toBe("thinking");
    expect(turns.find((turn) => turn.kind === "summary")?.text).toBe("summary text");
    expect(turns.filter((turn) => turn.kind === "system")).toHaveLength(2);
  });

  test("captures tool input, output and citation metadata", async () => {
    const source = (await discoverOpencode(await newDb())).sources[0];
    expect(source).toBeDefined();
    if (!source) return;

    const turns = turnsFor(await parseSource(source), "opencode:ses_1");
    const tool = turns.find((turn) => turn.kind === "tool-output");

    expect(tool).toMatchObject({ toolName: "shell" });
    expect(tool?.text).toContain("ls");
    expect(tool?.text).toContain("file.txt");
    expect(tool?.citation).toMatchObject({
      sessionID: "ses_1",
      messageID: "msg_assistant",
      ordinal: 2,
      callID: "call-1",
      status: "completed",
    });
  });

  test("includes archived sessions", async () => {
    const source = (await discoverOpencode(await newDb())).sources[0];
    expect(source).toBeDefined();
    if (!source) return;

    const batches = await parseSource(source);
    const session = batches.find((batch) => batch.sessions[0]?.id === "opencode:ses_archived")
      ?.sessions[0];

    expect(session).toMatchObject({
      id: "opencode:ses_archived",
      metadata: { archived: true, timeArchived: 700 },
    });
    expect(turnsFor(batches, "opencode:ses_archived")[0]?.text).toBe("archived hello");
  });

  test("returns no turns when nothing changed", async () => {
    const path = await newDb();
    const source = (await discoverOpencode(path)).sources[0];
    expect(source).toBeDefined();
    if (!source) return;

    const first = await parseSource(source);
    const checkpoint = first.at(-1)?.checkpoint;
    const next = await parseSource({ ...source, checkpoint: checkpoint ?? {} });

    expect(next.flatMap((batch) => batch.turns)).toHaveLength(0);
    expect(next[0]?.stats.sessions).toBe(0);
  });

  test("does not modify the source database", async () => {
    const path = await newDb();
    const before = createHash("sha1")
      .update(await readFile(path))
      .digest("hex");
    const source = (await discoverOpencode(path)).sources[0];
    expect(source).toBeDefined();
    if (!source) return;

    await parseSource(source);
    const after = createHash("sha1")
      .update(await readFile(path))
      .digest("hex");
    expect(after).toBe(before);
  });

  test("resumes from the stored session sequence", async () => {
    const path = await newDb();
    const source = (await discoverOpencode(path)).sources[0];
    expect(source).toBeDefined();
    if (!source) return;

    const first = await parseSource(source);
    const checkpoint = first.find(
      (batch) => batch.sessions[0]?.id === "opencode:ses_1",
    )?.checkpoint;
    expect(checkpoint?.lastSeqBySession?.ses_1).toBe(6);

    const opened = await openSqlite(path);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    opened.db.run("UPDATE session_v2 SET time_updated = ? WHERE id = ?", [3_000, "ses_1"]);
    opened.db.run(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        "msg_follow_up",
        "ses_1",
        "user",
        7,
        3_000,
        3_000,
        JSON.stringify({ text: "follow up", files: [], agents: [], time: { created: 3_000 } }),
      ],
    );
    opened.db.close();

    const next = await parseSource({ ...source, checkpoint: checkpoint ?? {} });
    const turns = turnsFor(next, "opencode:ses_1");
    expect(turns.some((turn) => turn.text === "follow up")).toBe(true);
    expect(next.at(-1)?.checkpoint.lastSeqBySession?.ses_1).toBe(7);
    expect(next.at(-1)?.checkpoint.maxTimeUpdated).toBe(3_000);
  });

  test("reports a schema mismatch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-opencode-"));
    dirs.push(dir);
    const path = join(dir, "bad.db");
    const opened = await openSqlite(path);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    opened.db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY)");
    opened.db.close();

    const source = (await discoverOpencode(path)).sources[0];
    expect(source).toBeDefined();
    if (!source) return;

    await expect(async () => {
      for await (const _batch of parseOpencode(source)) {
        // Drain the parser.
      }
    }).rejects.toThrow("OpenCode schema mismatch");
  });
});
