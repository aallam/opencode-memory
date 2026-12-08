import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import plugin from "../src/index";
import { openStore } from "../src/index/store";

type ContextHook = (event: {
  sessionID: string;
  system: { type: string; text: string }[];
  tools: Record<string, unknown>;
}) => Promise<void> | void;

interface SetupResult {
  cleanup: () => Promise<void>;
  tools: Record<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
  hooks: ContextHook[];
  dir: string;
  parentBySession: Map<string, string>;
}

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

async function setupPlugin(
  options: Record<string, unknown> = {},
  parentBySession = new Map<string, string>(),
): Promise<SetupResult> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-integration-"));
  dirs.push(dir);
  const tools: SetupResult["tools"] = {};
  const hooks: ContextHook[] = [];

  const editor = {
    list: () => [],
    get: () => undefined,
    namespace: () => undefined,
    add: (tool: { name: string }) => {
      tools[tool.name] = tool as SetupResult["tools"][string];
    },
    update: () => undefined,
    remove: () => undefined,
  };

  const context = {
    app: { name: "opencode", version: "test", channel: "test" },
    location: {
      directory: dir,
      project: { id: "project", directory: dir, canonical: dir },
    },
    options: {
      storePath: join(dir, "index.db"),
      claudeRoot: join(dir, ".claude"),
      codexRoot: join(dir, ".codex"),
      opencodeDbPath: join(dir, "opencode.db"),
      logPath: join(dir, "recall.log"),
      scanIntervalMs: 60_000,
      debug: false,
      ...options,
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) => {
        callback(editor);
        return { dispose: async () => undefined };
      },
    },
    session: {
      hook: async (_name: string, callback: ContextHook) => {
        hooks.push(callback);
        return { dispose: async () => undefined };
      },
      get: async ({ sessionID }: { sessionID: string }) => ({
        parentID: parentBySession.get(sessionID),
      }),
    },
  };

  const setup = plugin.setup as (value: unknown) => Promise<(() => Promise<void>) | void>;
  const cleanup = await setup(context);
  if (!cleanup) throw new Error("plugin setup did not return cleanup");
  cleanups.push(cleanup);
  return { cleanup, tools, hooks, dir, parentBySession };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    try {
      await cleanup();
    } catch {
      // The test already failed; cleanup is best effort.
    }
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("plugin wiring", () => {
  test("all tools register under the memory namespace", async () => {
    const { tools } = await setupPlugin();

    expect(Object.keys(tools).sort()).toEqual([
      "memory_context",
      "memory_get",
      "memory_messages",
      "memory_project",
      "memory_recall",
      "memory_sessions",
      "memory_sources",
    ]);
  });

  test("the nudge is added once without memory body text", async () => {
    const { hooks } = await setupPlugin();
    const hook = hooks[0];
    if (!hook) throw new Error("context hook was not registered");
    const event = {
      sessionID: "ses_primary",
      system: [] as { type: string; text: string }[],
      tools: {},
    };

    await hook(event);
    await hook(event);

    expect(event.system).toHaveLength(1);
    expect(event.system[0]?.text).toContain("opencode-memory: nudge");
    expect(event.system[0]?.text).not.toContain("MEMORY.md");
  });

  test("primary hides tools from child sessions", async () => {
    const parents = new Map([["ses_child", "ses_parent"]]);
    const { hooks } = await setupPlugin({}, parents);
    const hook = hooks[0];
    if (!hook) throw new Error("context hook was not registered");
    const tools: Record<string, unknown> = {
      memory_recall: {},
      memory_get: {},
      memory_context: {},
      memory_messages: {},
      memory_sessions: {},
      memory_sources: {},
      memory_project: {},
      read: {},
    };
    const event = { sessionID: "ses_child", system: [], tools };

    await hook(event);

    expect(Object.keys(tools)).toEqual(["read"]);
    expect(event.system).toHaveLength(0);
  });

  test("an unreadable store still registers tools and returns structured errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-integration-"));
    dirs.push(dir);
    const blocked = join(dir, "blocked");
    await writeFile(blocked, "not a directory");
    const { tools } = await setupPlugin({ storePath: join(blocked, "index.db") });

    const result = (await tools.memory_recall?.execute(
      { query: "anything" },
      {
        sessionID: "ses_primary",
        agent: "build",
        messageID: "msg_1",
        id: "call_1",
        signal: new AbortController().signal,
        progress: async () => undefined,
      },
    )) as { content: string };
    const body = JSON.parse(result.content) as Record<string, unknown>;

    expect(body.ok).toBe(false);
    expect(typeof body.error).toBe("string");
  });

  test("setup and cleanup stop the writer and close the store", async () => {
    const { cleanup, dir } = await setupPlugin();
    await cleanup();
    cleanups.length = 0;

    const reopened = await openStore(join(dir, "index.db"));
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    const leases = reopened.store.db.get<{ count: number }>(
      "SELECT count(*) AS count FROM writer_lease",
    );
    expect(leases?.count).toBe(0);
    reopened.store.close();
  });
});
