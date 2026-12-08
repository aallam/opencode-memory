import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { hashId } from "../bounded";
import { normalizeProject } from "../paths";
import { openSqliteReadOnly } from "../runtime/sqlite";
import type {
  Adapter,
  Discovery,
  ParseBatch,
  SessionRow,
  SkippedSource,
  SourceRef,
  TurnRow,
} from "./types";

const SCHEMA_TABLES = ["session_v2", "session_message", "session_part"] as const;

/** Discovers OpenCode's v2 history database as a single source. */
export async function discoverOpencode(dbPath: string): Promise<Discovery> {
  const path = resolve(dbPath);
  const skipped: SkippedSource[] = [];
  const info = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      skipped.push({ path, reason: "unreadable" });
    }
    return undefined;
  });
  if (!info) return { sources: [], skipped };
  if (info.isSymbolicLink()) return { sources: [], skipped: [{ path, reason: "symlink" }] };
  if (!info.isFile()) return { sources: [], skipped };

  return {
    sources: [
      {
        id: "opencode:db",
        harness: "opencode",
        kind: "opencode-db",
        path,
        mtimeMs: info.mtimeMs,
        size: info.size,
        checkpoint: {},
      },
    ],
    skipped,
  };
}

/**
 * Parses changed OpenCode v2 sessions from `opencode.db`, read-only. The
 * checkpoint advances by session and by the last message sequence read.
 */
export async function* parseOpencode(
  source: SourceRef,
  signal?: AbortSignal,
): AsyncGenerator<ParseBatch> {
  const opened = await openSqliteReadOnly(source.path);
  if (!opened.ok) throw new Error(opened.reason);

  try {
    const tables = opened.db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    );
    const names = new Set(tables.map((table) => table.name));
    const missing = SCHEMA_TABLES.filter((table) => !names.has(table));
    if (missing.length > 0) {
      throw new Error(`OpenCode schema mismatch: missing ${missing.join(", ")}`);
    }

    const since = source.checkpoint.maxTimeUpdated ?? 0;
    const archivedSince = source.checkpoint.maxArchivedAt ?? 0;
    const lastSeqBySession = { ...(source.checkpoint.lastSeqBySession ?? {}) };
    const sessions = opened.db.all<SessionDbRow>(
      `SELECT id, parent_id, directory, title, time_created, time_updated,
        time_archived, agent, model
       FROM session_v2
       WHERE time_updated > ? OR coalesce(time_archived, 0) > ?
       ORDER BY time_updated ASC`,
      [since, archivedSince],
    );

    if (sessions.length === 0) {
      yield {
        sourceId: source.id,
        sessions: [],
        turns: [],
        docs: [],
        evidence: [],
        checkpoint: { ...source.checkpoint, lastSeqBySession },
        stats: { sessions: 0 },
      };
      return;
    }

    let maxTimeUpdated = since;
    let maxArchivedAt = archivedSince;
    for (const session of sessions) {
      if (signal?.aborted) return;

      const sessionId = `opencode:${session.id}`;
      const directory = normalizeProject(session.directory);
      const lastSeq = lastSeqBySession[session.id] ?? 0;
      const fromSeq = lastSeq > 0 ? Math.max(0, lastSeq - 4) : 0;
      const messages = opened.db.all<MessageDbRow>(
        `SELECT id, type, seq, time_created, time_updated, data
         FROM session_message
         WHERE session_id = ? AND seq >= ?
         ORDER BY seq ASC`,
        [session.id, fromSeq],
      );

      const turns: TurnRow[] = [];
      const stats: Record<string, number> = {};
      let maxSeq = lastSeq;

      const count = (key: string) => {
        stats[key] = (stats[key] ?? 0) + 1;
      };
      const addTurn = (input: {
        id: string;
        seq: number;
        role: string;
        kind: string;
        text: string;
        toolName?: string;
        timeMs?: number;
        citation: Record<string, unknown>;
      }) => {
        const turn: TurnRow = {
          ...input,
          sourceId: source.id,
          sessionId,
          harness: "opencode",
          project: directory,
          directory,
          hash: hashId([source.id, input.id, input.text]),
        };
        turns.push(turn);
        count("turns");
      };

      for (const message of messages) {
        maxSeq = Math.max(maxSeq, Number(message.seq));
        count("messages");
        const data = parseJson(message.data);
        if (!data) {
          count("malformed");
          continue;
        }

        const messageTime =
          numberValue(asRecord(data.time).created) ?? Number(message.time_created);
        const messageType = message.type;
        if (messageType === "user") {
          const text = stringValue(data.text);
          if (text) {
            addTurn({
              id: `opencode:${session.id}:${message.id}`,
              seq: Number(message.seq) * 1_000,
              role: "user",
              kind: "message",
              text,
              timeMs: messageTime,
              citation: {
                sessionID: session.id,
                messageID: message.id,
                files: data.files,
                agents: data.agents,
              },
            });
          } else {
            count("skipped");
          }
        } else if (messageType === "assistant") {
          const parts = opened.db.all<PartDbRow>(
            `SELECT message_id, ordinal, type, call_id, data
             FROM session_part
             WHERE session_id = ? AND message_id = ?
             ORDER BY ordinal ASC`,
            [session.id, message.id],
          );
          const agent = stringValue(data.agent);
          const model = data.model;
          const tokens = data.tokens;
          const cost = numberValue(data.cost);

          for (const part of parts) {
            const partData = parseJson(part.data);
            if (!partData) {
              count("malformed");
              continue;
            }
            const partType = stringValue(part.type) ?? stringValue(partData.type) ?? "unknown";
            const partTime =
              numberValue(asRecord(partData.time).created) ?? Number(message.time_created);
            const baseCitation = {
              sessionID: session.id,
              messageID: message.id,
              ordinal: Number(part.ordinal),
              partType,
              ...(agent ? { agent } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(tokens !== undefined ? { tokens } : {}),
              ...(cost !== undefined ? { cost } : {}),
            };

            if (partType === "text") {
              const text = stringValue(partData.text);
              if (text) {
                addTurn({
                  id: `opencode:${session.id}:${message.id}:${part.ordinal}`,
                  seq: Number(message.seq) * 1_000 + Number(part.ordinal),
                  role: "assistant",
                  kind: "message",
                  text,
                  timeMs: partTime,
                  citation: baseCitation,
                });
              } else {
                count("skipped");
              }
            } else if (partType === "reasoning") {
              const text = stringValue(partData.text);
              if (text) {
                addTurn({
                  id: `opencode:${session.id}:${message.id}:${part.ordinal}`,
                  seq: Number(message.seq) * 1_000 + Number(part.ordinal),
                  role: "assistant",
                  kind: "reasoning",
                  text,
                  timeMs: partTime,
                  citation: baseCitation,
                });
              } else {
                count("skipped");
              }
            } else if (partType === "tool") {
              const state = asRecord(partData.state);
              const toolName = stringValue(partData.name) ?? "unknown";
              const input = stringify(state.input);
              const output =
                textValue(state.content) ??
                stringValue(state.output) ??
                (state.output !== undefined ? stringify(state.output) : undefined);
              const text =
                [input, output]
                  .filter((value) => value !== undefined && value !== "" && value !== "{}")
                  .join("\n") || toolName;
              const kind = output !== undefined && output !== "" ? "tool-output" : "tool";
              const callID = stringValue(partData.id) ?? stringValue(part.call_id);
              const status = stringValue(state.status);
              addTurn({
                id: `opencode:${session.id}:${message.id}:${part.ordinal}`,
                seq: Number(message.seq) * 1_000 + Number(part.ordinal),
                role: "assistant",
                kind,
                toolName,
                text,
                timeMs: partTime,
                citation: {
                  ...baseCitation,
                  ...(callID ? { callID } : {}),
                  ...(status ? { status } : {}),
                },
              });
            } else {
              count(`unknown:part:${partType}`);
            }
          }
        } else if (messageType === "compaction") {
          const text = stringValue(data.summary) ?? stringValue(data.text);
          if (text) {
            addTurn({
              id: `opencode:${session.id}:${message.id}`,
              seq: Number(message.seq) * 1_000,
              role: "system",
              kind: "summary",
              text,
              timeMs: messageTime,
              citation: { sessionID: session.id, messageID: message.id },
            });
          } else {
            count("skipped");
          }
        } else if (messageType === "system" || messageType === "synthetic") {
          const text = stringValue(data.text);
          if (text) {
            addTurn({
              id: `opencode:${session.id}:${message.id}`,
              seq: Number(message.seq) * 1_000,
              role: "system",
              kind: "system",
              text,
              timeMs: messageTime,
              citation: { sessionID: session.id, messageID: message.id },
            });
          } else {
            count("skipped");
          }
        } else if (
          messageType === "idle" ||
          messageType === "agent-switched" ||
          messageType === "model-switched"
        ) {
          count("metadata");
        } else {
          count(`unknown:message:${messageType}`);
        }
      }

      lastSeqBySession[session.id] = maxSeq;
      maxTimeUpdated = Math.max(maxTimeUpdated, Number(session.time_updated));
      maxArchivedAt = Math.max(maxArchivedAt, Number(session.time_archived ?? 0));
      const sessionRow: SessionRow = {
        id: sessionId,
        sourceId: source.id,
        harness: "opencode",
        externalId: session.id,
        parentId: session.parent_id ? `opencode:${session.parent_id}` : undefined,
        project: directory,
        directory,
        title: stringValue(session.title) ?? `OpenCode session ${session.id.slice(0, 8)}`,
        createdMs: Number(session.time_created),
        updatedMs: Number(session.time_updated),
        metadata: {
          archived: session.time_archived != null,
          ...(session.time_archived != null ? { timeArchived: Number(session.time_archived) } : {}),
          ...(session.agent ? { agent: session.agent } : {}),
          ...(session.model ? { model: session.model } : {}),
        },
      };

      yield {
        sourceId: source.id,
        sessions: [sessionRow],
        turns,
        docs: [],
        evidence: [],
        checkpoint: {
          maxTimeUpdated,
          maxArchivedAt,
          lastSeqBySession: { ...lastSeqBySession },
        },
        stats: { ...stats, sessions: 1 },
      };
    }
  } finally {
    opened.db.close();
  }
}

/** Creates a read-only OpenCode v2 adapter for a database path. */
export function createOpencodeAdapter(options: { dbPath: string }): Adapter {
  return {
    id: "opencode-db",
    discover: () => discoverOpencode(options.dbPath),
    parse: (source, signal) => parseOpencode(source, signal),
  };
}

interface SessionDbRow {
  id: string;
  parent_id: string | null;
  directory: string;
  title: string | null;
  time_created: number;
  time_updated: number;
  time_archived: number | null;
  agent: string | null;
  model: string | null;
}

interface MessageDbRow {
  id: string;
  type: string;
  seq: number;
  time_created: number;
  time_updated: number;
  data: string;
}

interface PartDbRow {
  message_id: string;
  ordinal: number;
  type: string;
  call_id: string | null;
  data: string;
}

function parseJson(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function textValue(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() !== "" ? value : undefined;
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        if (typeof item === "string") return item;
        return stringValue(asRecord(item).text) ?? "";
      })
      .filter((part) => part !== "");
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (value !== null && typeof value === "object") {
    const record = asRecord(value);
    return stringValue(record.text) ?? stringValue(record.output);
  }
  return undefined;
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value);
  }
}
