import { openSqlite } from "../../src/runtime/sqlite";

/** Creates a minimal OpenCode v2 history database for adapter tests. */
export async function createOpencodeDb(path: string): Promise<void> {
  const opened = await openSqlite(path);
  if (!opened.ok) throw new Error(opened.reason);
  const db = opened.db;

  db.exec(`CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    directory TEXT NOT NULL,
    title TEXT,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    time_archived INTEGER,
    agent TEXT,
    model TEXT
  )`);
  db.exec(`CREATE TABLE session_message (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    type TEXT NOT NULL,
    seq INTEGER NOT NULL,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    data TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE session_part (
    message_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    type TEXT NOT NULL,
    call_id TEXT,
    time_created INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (message_id, ordinal)
  )`);

  db.run(
    `INSERT INTO session_v2 (id, parent_id, directory, title, time_created, time_updated, time_archived, agent, model)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ["ses_1", null, "/Users/fixture", "OpenCode fixture", 1_000, 2_000, null, "build", "gpt-6"],
  );
  db.run(
    `INSERT INTO session_v2 (id, parent_id, directory, title, time_created, time_updated, time_archived, agent, model)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ["ses_archived", null, "/Users/archived", "Archived session", 500, 600, 700, null, null],
  );

  db.run(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "msg_user",
      "ses_1",
      "user",
      1,
      1_000,
      1_000,
      JSON.stringify({ text: "hello", files: [], agents: [], time: { created: 1_000 } }),
    ],
  );
  db.run(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "msg_assistant",
      "ses_1",
      "assistant",
      2,
      1_100,
      1_100,
      JSON.stringify({
        time: { created: 1_100 },
        agent: "build",
        model: { id: "gpt-6", providerID: "provider" },
        tokens: { input: 1, output: 2 },
        cost: 0,
        content: [],
      }),
    ],
  );
  db.run(
    `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "msg_assistant",
      "ses_1",
      0,
      "text",
      null,
      1_100,
      JSON.stringify({ type: "text", text: "hi" }),
    ],
  );
  db.run(
    `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "msg_assistant",
      "ses_1",
      1,
      "reasoning",
      null,
      1_100,
      JSON.stringify({ type: "reasoning", text: "thinking" }),
    ],
  );
  db.run(
    `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "msg_assistant",
      "ses_1",
      2,
      "tool",
      null,
      1_100,
      JSON.stringify({
        type: "tool",
        id: "call-1",
        name: "shell",
        state: {
          status: "completed",
          input: { cmd: "ls" },
          content: [{ type: "text", text: "file.txt" }],
        },
      }),
    ],
  );
  db.run(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "msg_compaction",
      "ses_1",
      "compaction",
      3,
      1_200,
      1_200,
      JSON.stringify({ summary: "summary text", status: "completed" }),
    ],
  );
  db.run(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "msg_system",
      "ses_1",
      "system",
      4,
      1_300,
      1_300,
      JSON.stringify({ text: "system message" }),
    ],
  );
  db.run(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "msg_synthetic",
      "ses_1",
      "synthetic",
      5,
      1_400,
      1_400,
      JSON.stringify({ text: "synthetic message" }),
    ],
  );
  db.run(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ["msg_idle", "ses_1", "idle", 6, 1_500, 1_500, JSON.stringify({})],
  );
  db.run(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "msg_archived_user",
      "ses_archived",
      "user",
      1,
      600,
      600,
      JSON.stringify({ text: "archived hello", files: [], agents: [], time: { created: 600 } }),
    ],
  );

  db.close();
}
