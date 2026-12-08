import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createClaudeMemoryAdapter } from "../src/adapters/claude";
import { createCodexMemoryAdapter } from "../src/adapters/codex";
import { createOpencodeAdapter } from "../src/adapters/opencode";
import { runScan } from "../src/index/scan";
import { openStore, type SessionRow, type Store, type TurnRow } from "../src/index/store";
import { createWriter } from "../src/index/writer";
import { createLogger } from "../src/log";
import { parseOptions } from "../src/options";
import { openSqlite } from "../src/runtime/sqlite";
import { search } from "../src/search/query";
import { memorySourcesTool } from "../src/tools/recall-sources";
import type { ToolDeps } from "../src/tools/shared";
import { createOpencodeDb } from "./fixtures/opencode-db";
import type { ToolContext } from "@opencode/plugin/promise/tool";

const dirs: string[] = [];
const stores: Store[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-security-"));
  dirs.push(dir);
  return dir;
}

async function newStore(): Promise<Store> {
  const opened = await openStore(join(await tempDir(), "index.db"));
  if (!opened.ok) throw new Error(opened.reason);
  stores.push(opened.store);
  return opened.store;
}

afterEach(async () => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // Already closed.
    }
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function deps(store: Store): ToolDeps {
  return {
    store,
    options: parseOptions({}).options,
    opencodeDbPath: "/nonexistent/opencode.db",
    project: "/Users/fixture",
    directory: "/Users/fixture",
    index: () => ({ ready: true, indexing: false }),
    isChildSession: async () => false,
  };
}

function context(): ToolContext {
  return {
    sessionID: "ses_primary",
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    signal: new AbortController().signal,
    progress: async () => undefined,
  } as unknown as ToolContext;
}

async function hashFile(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("security", () => {
  test("skips a symlink outside the root and reports it", async () => {
    const root = await tempDir();
    const memoryDir = join(root, "projects", "fixture", "memory");
    await mkdir(memoryDir, { recursive: true });
    await writeFile(join(memoryDir, "MEMORY.md"), "# Memory\nkept\n", "utf8");
    const link = join(memoryDir, "outside.md");
    await symlink("/etc/passwd", link);

    const store = await newStore();
    const adapter = createClaudeMemoryAdapter({ root });
    await runScan(store, [adapter], { scanBudgetMs: 60_000, concurrency: 1 });

    const body = JSON.parse(
      (
        (await memorySourcesTool(deps(store)).execute({ verbose: false } as never, context())) as {
          content: string;
        }
      ).content,
    ) as { skipped: { path: string; reason: string }[] };

    expect(body.skipped).toContainEqual({ path: link, reason: "symlink" });
  });

  test("does not modify OpenCode or Codex source databases", async () => {
    const root = await tempDir();
    const opencodePath = join(root, "opencode.db");
    await createOpencodeDb(opencodePath);

    const codexRoot = join(root, ".codex");
    await mkdir(codexRoot, { recursive: true });
    const codexPath = join(codexRoot, "memories_1.sqlite");
    const opened = await openSqlite(codexPath);
    if (!opened.ok) throw new Error(opened.reason);
    opened.db.exec(`CREATE TABLE stage1_outputs (
      thread_id TEXT PRIMARY KEY,
      source_updated_at INTEGER,
      raw_memory TEXT,
      rollout_summary TEXT,
      rollout_slug TEXT,
      usage_count INTEGER,
      last_usage INTEGER,
      generated_at INTEGER
    )`);
    opened.db.run(
      `INSERT INTO stage1_outputs
       (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, usage_count, last_usage, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "thread-1",
        1_000,
        "cwd: /Users/fixture\nrollout_path: /rollout.jsonl",
        "summary",
        "slug",
        1,
        2,
        3,
      ],
    );
    opened.db.close();

    const beforeOpenCode = await hashFile(opencodePath);
    const beforeCodex = await hashFile(codexPath);
    const store = await newStore();
    await runScan(
      store,
      [
        createOpencodeAdapter({ dbPath: opencodePath }),
        createCodexMemoryAdapter({ root: codexRoot }),
      ],
      { scanBudgetMs: 60_000, concurrency: 1 },
    );
    const afterOpenCode = await hashFile(opencodePath);
    const afterCodex = await hashFile(codexPath);

    expect(afterOpenCode).toBe(beforeOpenCode);
    expect(afterCodex).toBe(beforeCodex);
  });

  test("does not log source content", async () => {
    const root = await tempDir();
    const memoryDir = join(root, "projects", "fixture", "memory");
    await mkdir(memoryDir, { recursive: true });
    await writeFile(join(memoryDir, "MEMORY.md"), "TOKEN=super-secret\n", "utf8");
    const store = await newStore();
    const logPath = join(root, "recall.log");
    const logger = createLogger({ path: logPath, enabled: true });
    const writer = createWriter(
      store,
      [createClaudeMemoryAdapter({ root })],
      {
        scanIntervalMs: 60_000,
        fullScanIntervalMs: 60_000,
        scanBudgetMs: 60_000,
        concurrency: 1,
        leaseTtlMs: 5_000,
      },
      logger,
    );

    writer.start();
    await waitFor(() => writer.status().ready, 5_000);
    await writer.stop();
    await logger.flush();

    const log = await readFile(logPath, "utf8").catch(() => "");
    expect(log).not.toContain("super-secret");
  });

  test("keeps the schema after an injection-shaped FTS query", async () => {
    const store = await newStore();
    await expect(
      search(store, {
        query: '"; DROP TABLE turns; --',
        scope: "project",
        project: "/Users/fixture",
      }),
    ).resolves.toBeDefined();
    expect(
      store.db.get("SELECT name FROM sqlite_master WHERE name = 'turns' AND type = 'table'"),
    ).toBeDefined();
  });

  test("caps regex work over a large candidate set", async () => {
    const store = await newStore();
    const session: SessionRow = {
      id: "opencode:large",
      sourceId: "seed",
      harness: "opencode",
      externalId: "large",
      project: "/Users/fixture",
      directory: "/Users/fixture",
      title: "Large",
      createdMs: 1_000,
      updatedMs: 2_000,
    };
    store.upsertSession(session);
    const turns: TurnRow[] = Array.from({ length: 5_001 }, (_, index) => ({
      id: `turn:large:${index}`,
      sourceId: "seed",
      sessionId: session.id,
      harness: "opencode",
      seq: index,
      role: "user",
      kind: "message",
      timeMs: index,
      text: `needle ${index}`,
      project: "/Users/fixture",
      directory: "/Users/fixture",
      hash: "hash",
    }));
    for (let index = 0; index < turns.length; index += 500) {
      store.upsertTurns(turns.slice(index, index + 500));
    }

    const response = await search(store, {
      query: "needle",
      match: "regex",
      scope: "project",
      project: "/Users/fixture",
      limit: 10,
    });

    expect(response.coverage.capped).toBe(true);
  });
});
