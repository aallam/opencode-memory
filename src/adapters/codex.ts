import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { hashId } from "../bounded";
import { normalizeProject } from "../paths";
import { openSqliteReadOnly } from "../runtime/sqlite";
import { readJsonlHead, readJsonlLines } from "./jsonl";
import type {
  Adapter,
  Discovery,
  DocRow,
  EvidenceRow,
  ParseBatch,
  SessionRow,
  SkippedSource,
  SourceRef,
  TurnRow,
} from "./types";

const MAX_MEMORY_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const BATCH_TURNS = 200;

/**
 * Discovers Codex memory files and the memory SQLite database. Rollout summary
 * files covered by a newer `stage1_outputs` row are skipped.
 */
export async function discoverCodexMemory(
  root: string,
  options: { sqliteThreads?: Map<string, number> } = {},
): Promise<Discovery> {
  const memories = join(root, "memories");
  const sqlitePath = join(root, "memories_1.sqlite");
  const sqliteThreads = options.sqliteThreads ?? (await readSqliteThreads(sqlitePath));
  const sources: SourceRef[] = [];
  const skipped: SkippedSource[] = [];

  const addFile = async (path: string, kind: "codex-memory") => {
    const info = await lstat(path).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        skipped.push({ path, reason: "unreadable" });
      }
      return undefined;
    });
    if (!info) return;
    if (info.isSymbolicLink()) {
      skipped.push({ path, reason: "symlink" });
      return;
    }
    if (!info.isFile()) return;
    if (info.size > MAX_MEMORY_BYTES) {
      skipped.push({ path, reason: "too-large" });
      return;
    }
    sources.push({
      id: `codex-memory:${relative(memories, path).split(sep).join("/")}`,
      harness: "codex",
      kind,
      path,
      mtimeMs: info.mtimeMs,
      size: info.size,
      checkpoint: {},
    });
  };

  for (const name of ["MEMORY.md", "memory_summary.md", "raw_memories.md"]) {
    await addFile(join(memories, name), "codex-memory");
  }

  const rolloutDir = join(memories, "rollout_summaries");
  const rollouts = await readdir(rolloutDir, { withFileTypes: true }).catch(() => []);
  for (const entry of rollouts) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".md")) continue;
    const path = join(rolloutDir, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (!info) {
      skipped.push({ path, reason: "unreadable" });
      continue;
    }
    if (info.isSymbolicLink()) {
      skipped.push({ path, reason: "symlink" });
      continue;
    }
    if (!info.isFile()) continue;
    if (info.size > MAX_MEMORY_BYTES) {
      skipped.push({ path, reason: "too-large" });
      continue;
    }
    const header = await readHeader(path);
    const threadId = header.thread_id;
    if (threadId && sqliteThreads.has(threadId)) continue;
    sources.push({
      id: `codex-memory:${relative(memories, path).split(sep).join("/")}`,
      harness: "codex",
      kind: "codex-memory",
      path,
      mtimeMs: info.mtimeMs,
      size: info.size,
      checkpoint: {},
    });
  }

  const extensionRoot = join(memories, "extensions");
  for (const path of await walkMarkdown(extensionRoot, skipped)) {
    await addFile(path, "codex-memory");
  }

  const sqlite = await lstat(sqlitePath).catch(() => undefined);
  if (sqlite?.isSymbolicLink()) {
    skipped.push({ path: sqlitePath, reason: "symlink" });
  } else if (sqlite?.isFile()) {
    sources.push({
      id: "codex-sqlite:memories",
      harness: "codex",
      kind: "codex-sqlite",
      path: sqlitePath,
      mtimeMs: sqlite.mtimeMs,
      size: sqlite.size,
      checkpoint: { maxGeneratedAt: 0 },
    });
  }

  return {
    sources: sources.sort((left, right) => left.path.localeCompare(right.path)),
    skipped,
  };
}

/** Parses one Codex memory file or the memory SQLite database. */
export async function* parseCodexMemory(
  source: SourceRef,
  signal?: AbortSignal,
  options: { sqliteThreads?: Map<string, number> } = {},
): AsyncGenerator<ParseBatch> {
  if (signal?.aborted) return;
  if (source.kind === "codex-sqlite") {
    yield* parseCodexSqlite(source, signal);
    return;
  }
  if (source.size > MAX_MEMORY_BYTES) {
    throw new Error(`Codex memory file exceeds ${MAX_MEMORY_BYTES} bytes: ${source.path}`);
  }

  const content = await readFile(source.path, "utf8");
  const name = basename(source.path);
  let parsed: ParsedDocs;

  if (name === "MEMORY.md") {
    parsed = parseTaskGroups(source, content);
  } else if (name === "memory_summary.md") {
    parsed = parseSummary(source, content);
  } else if (name === "raw_memories.md") {
    parsed = parseRawMemories(source, content, options.sqliteThreads);
  } else if (source.path.includes(`${sep}rollout_summaries${sep}`)) {
    parsed = parseRolloutSummary(source, content, options.sqliteThreads);
  } else {
    parsed = parseExtension(source, content);
  }

  yield {
    sourceId: source.id,
    sessions: [],
    turns: [],
    docs: parsed.docs,
    evidence: parsed.evidence,
    checkpoint: {
      byteOffset: Buffer.byteLength(content, "utf8"),
      lineOffset: content.split("\n").length,
    },
    stats: { docs: parsed.docs.length, evidence: parsed.evidence.length },
  };
}

/** Creates a read-only Codex memory adapter for a Codex root. */
export function createCodexMemoryAdapter(options: { root: string }): Adapter {
  let threads: Promise<Map<string, number>> | undefined;
  const getThreads = () => (threads ??= readSqliteThreads(join(options.root, "memories_1.sqlite")));

  return {
    id: "codex-memory",
    discover: async () => discoverCodexMemory(options.root, { sqliteThreads: await getThreads() }),
    parse: async function* (source, signal) {
      const sqliteThreads = await getThreads();
      yield* parseCodexMemory(source, signal, { sqliteThreads });
    },
  };
}

/** Discovers Codex session rollouts under `sessions/` and `archived_sessions/`. */
export async function discoverCodexTranscripts(root: string): Promise<Discovery> {
  const sources: SourceRef[] = [];
  const skipped: SkippedSource[] = [];
  const add = async (path: string) => {
    const info = await lstat(path).catch(() => undefined);
    if (!info) {
      skipped.push({ path, reason: "unreadable" });
      return;
    }
    if (info.isSymbolicLink()) {
      skipped.push({ path, reason: "symlink" });
      return;
    }
    if (!info.isFile()) return;
    sources.push({
      id: `codex-jsonl:${relative(root, path).split(sep).join("/")}`,
      harness: "codex",
      kind: "codex-jsonl",
      path,
      mtimeMs: info.mtimeMs,
      size: info.size,
      checkpoint: {},
    });
  };

  for (const directory of [join(root, "sessions"), join(root, "archived_sessions")]) {
    for (const path of await walkJsonl(directory, skipped)) await add(path);
  }

  return {
    sources: sources.sort((left, right) => left.path.localeCompare(right.path)),
    skipped,
  };
}

/**
 * Parses a Codex rollout JSONL incrementally. `response_item` records carry the
 * searchable content; `event_msg` records are deduplicated against them and
 * enrich the matching tool or assistant turns.
 */
export async function* parseCodexTranscript(
  source: SourceRef,
  signal?: AbortSignal,
): AsyncGenerator<ParseBatch> {
  const head = await readJsonlHead(source.path, 20);
  const sessionMeta = head.find((record) => record.type === "session_meta");
  const sessionPayload = asRecord(sessionMeta?.payload);
  const threadId = stringValue(sessionPayload.id) ?? fallbackThreadId(source.path);
  const sessionId = `codex:${threadId}`;

  let project = stringValue(sessionPayload.cwd)
    ? normalizeProject(stringValue(sessionPayload.cwd)!)
    : undefined;
  let title: string | undefined;
  let createdMs =
    parseTimestamp(sessionPayload.timestamp) ?? parseTimestamp(sessionMeta?.timestamp);
  let updatedMs = createdMs;
  let model = stringValue(sessionPayload.model);
  let timezone: string | undefined;
  let approvalPolicy: string | undefined;
  let lastByteOffset =
    source.size < (source.checkpoint.byteOffset ?? 0) ? 0 : (source.checkpoint.byteOffset ?? 0);
  let lastLineNumber = lastByteOffset === 0 ? 0 : (source.checkpoint.lineOffset ?? 0);
  let turns: TurnRow[] = [];
  let stats: Record<string, number> = {};
  const seen = new Map<string, true>();
  const callTools = new Map<string, string>();
  const outputTurns = new Map<string, TurnRow>();
  const callMeta = new Map<string, Record<string, unknown>>();

  const count = (key: string) => {
    stats[key] = (stats[key] ?? 0) + 1;
  };
  const takeStats = () => {
    const value = stats;
    stats = {};
    return value;
  };
  const session = (): SessionRow => ({
    id: sessionId,
    sourceId: source.id,
    harness: "codex",
    externalId: threadId,
    project,
    directory: project,
    title: title ?? `Codex session ${threadId.slice(0, 8)}`,
    createdMs,
    updatedMs,
    metadata: {
      ...(stringValue(sessionPayload.cli_version)
        ? { cliVersion: stringValue(sessionPayload.cli_version) }
        : {}),
      ...(stringValue(sessionPayload.model_provider)
        ? { modelProvider: stringValue(sessionPayload.model_provider) }
        : {}),
      ...(stringValue(sessionPayload.source) ? { source: stringValue(sessionPayload.source) } : {}),
      ...(stringValue(sessionPayload.originator)
        ? { originator: stringValue(sessionPayload.originator) }
        : {}),
      ...(model ? { model } : {}),
      ...(timezone ? { timezone } : {}),
      ...(approvalPolicy ? { approvalPolicy } : {}),
    },
  });
  const emit = (): ParseBatch => ({
    sourceId: source.id,
    sessions: [session()],
    turns,
    docs: [],
    evidence: [],
    checkpoint: { byteOffset: lastByteOffset, lineOffset: lastLineNumber },
    stats: { ...takeStats(), turns: turns.length },
  });
  const remember = (role: string, text: string) => {
    seen.set(`${role}\u0000${normalizeText(text)}`, true);
    if (seen.size > 2_000) {
      const first = seen.keys().next().value;
      if (first !== undefined) seen.delete(first);
    }
  };
  const updateTimes = (timestamp: number | undefined) => {
    if (timestamp === undefined) return;
    createdMs = createdMs === undefined ? timestamp : Math.min(createdMs, timestamp);
    updatedMs = updatedMs === undefined ? timestamp : Math.max(updatedMs, timestamp);
  };

  for await (const item of readJsonlLines(
    source.path,
    lastByteOffset,
    lastLineNumber,
    MAX_LINE_BYTES,
  )) {
    if (signal?.aborted) return;
    lastByteOffset = item.byteOffset;
    lastLineNumber = item.lineNumber;
    count("lines");
    if (item.tooLarge) {
      count("tooLargeLine");
      continue;
    }
    if (item.line.trim() === "") continue;

    let record: unknown;
    try {
      record = JSON.parse(item.line);
    } catch {
      count("malformed");
      continue;
    }
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      count("malformed");
      continue;
    }
    const value = record as Record<string, unknown>;
    const payload = asRecord(value.payload);
    const type = stringValue(value.type) ?? "unknown";
    updateTimes(parseTimestamp(value.timestamp) ?? parseTimestamp(payload.timestamp));
    if (typeof payload.cwd === "string") project = normalizeProject(payload.cwd);

    if (type === "session_meta") {
      model = stringValue(payload.model) ?? model;
      count("metadata");
      continue;
    }
    if (type === "turn_context") {
      model = stringValue(payload.model) ?? model;
      timezone = stringValue(payload.timezone) ?? timezone;
      approvalPolicy = stringValue(payload.approval_policy) ?? approvalPolicy;
      count("metadata");
      continue;
    }

    if (type === "response_item") {
      const payloadType = stringValue(payload.type) ?? "unknown";
      if (payloadType === "message") {
        const role = stringValue(payload.role) ?? "system";
        const kind = role === "developer" || role === "system" ? "system" : "message";
        const contents = Array.isArray(payload.content)
          ? payload.content
          : typeof payload.content === "string"
            ? [payload.content]
            : [];
        for (let index = 0; index < contents.length; index += 1) {
          const block =
            typeof contents[index] === "string"
              ? { type: "text", text: contents[index] }
              : asRecord(contents[index]);
          const text = stringValue(block.text);
          if (!text) continue;
          const turnId = `codex:${threadId}:${item.lineNumber}:${payloadType}-${index}`;
          turns.push({
            id: turnId,
            sourceId: source.id,
            sessionId,
            harness: "codex",
            seq: item.lineNumber * 1_000 + index,
            role,
            kind,
            timeMs: parseTimestamp(value.timestamp),
            text,
            project,
            directory: project,
            citation: {
              threadId,
              line: item.lineNumber,
              role,
              phase: stringValue(payload.phase),
            },
            hash: hashId([source.id, turnId, text]),
          });
          count("turn");
          remember(role, text);
          if (role === "user" && kind === "message" && title === undefined) {
            title = text.slice(0, 80);
          }
        }
      } else if (payloadType === "function_call" || payloadType === "custom_tool_call") {
        const toolName = stringValue(payload.name) ?? payloadType;
        const callId = stringValue(payload.call_id) ?? `${item.lineNumber}`;
        const args = stringValue(payload.arguments) ?? stringValue(payload.input) ?? "";
        const text = `${toolName}\n${args}`;
        const turnId = `codex:${threadId}:${item.lineNumber}:tool`;
        const turn: TurnRow = {
          id: turnId,
          sourceId: source.id,
          sessionId,
          harness: "codex",
          seq: item.lineNumber * 1_000,
          role: "assistant",
          kind: "tool",
          toolName,
          timeMs: parseTimestamp(value.timestamp),
          text,
          project,
          directory: project,
          citation: { threadId, callId, line: item.lineNumber },
          hash: hashId([source.id, turnId, text]),
        };
        turns.push(turn);
        callTools.set(callId, toolName);
        count("turn");
      } else if (
        payloadType === "function_call_output" ||
        payloadType === "custom_tool_call_output"
      ) {
        const callId = stringValue(payload.call_id) ?? `${item.lineNumber}`;
        const toolName = callTools.get(callId) ?? "unknown";
        const text = textValue(payload.output) ?? "output";
        const turnId = `codex:${threadId}:${item.lineNumber}:tool-output`;
        const extra = callMeta.get(callId);
        if (extra) callMeta.delete(callId);
        const turn: TurnRow = {
          id: turnId,
          sourceId: source.id,
          sessionId,
          harness: "codex",
          seq: item.lineNumber * 1_000,
          role: "tool",
          kind: "tool-output",
          toolName,
          timeMs: parseTimestamp(value.timestamp),
          text,
          project,
          directory: project,
          citation: { threadId, callId, line: item.lineNumber, ...extra },
          hash: hashId([source.id, turnId, text]),
        };
        turns.push(turn);
        outputTurns.set(callId, turn);
        count("turn");
      } else if (payloadType === "reasoning") {
        const text = joinText(payload.summary) ?? joinText(payload.content);
        if (text) {
          const turnId = `codex:${threadId}:${item.lineNumber}:reasoning`;
          turns.push({
            id: turnId,
            sourceId: source.id,
            sessionId,
            harness: "codex",
            seq: item.lineNumber * 1_000,
            role: "assistant",
            kind: "reasoning",
            timeMs: parseTimestamp(value.timestamp),
            text,
            project,
            directory: project,
            citation: { threadId, line: item.lineNumber },
            hash: hashId([source.id, turnId, text]),
          });
          count("turn");
        }
      } else if (payloadType === "summary") {
        const text = joinText(payload.summary);
        if (text) {
          const turnId = `codex:${threadId}:${item.lineNumber}:summary`;
          turns.push({
            id: turnId,
            sourceId: source.id,
            sessionId,
            harness: "codex",
            seq: item.lineNumber * 1_000,
            role: "system",
            kind: "summary",
            timeMs: parseTimestamp(value.timestamp),
            text,
            project,
            directory: project,
            citation: { threadId, line: item.lineNumber },
            hash: hashId([source.id, turnId, text]),
          });
          count("turn");
        }
      } else if (payloadType === "web_search_call") {
        const action = asRecord(payload.action);
        const query = stringValue(action.query) ?? stringValue(payload.query);
        const callId = stringValue(payload.call_id) ?? `${item.lineNumber}`;
        const text = query ? `web_search\n${query}` : "web_search";
        const turnId = `codex:${threadId}:${item.lineNumber}:web-search`;
        const turn: TurnRow = {
          id: turnId,
          sourceId: source.id,
          sessionId,
          harness: "codex",
          seq: item.lineNumber * 1_000,
          role: "assistant",
          kind: "tool",
          toolName: "web_search",
          timeMs: parseTimestamp(value.timestamp),
          text,
          project,
          directory: project,
          citation: { threadId, callId, line: item.lineNumber },
          hash: hashId([source.id, turnId, text]),
        };
        turns.push(turn);
        callTools.set(callId, "web_search");
        outputTurns.set(callId, turn);
        count("turn");
      } else {
        count(`unknown:response_item:${payloadType}`);
      }
    } else if (type === "event_msg") {
      const eventType = stringValue(payload.type) ?? "unknown";
      if (eventType === "user_message" || eventType === "agent_message") {
        const role = eventType === "user_message" ? "user" : "assistant";
        const text = stringValue(payload.message) ?? stringValue(payload.text);
        if (!text) continue;
        const key = `${role}\u0000${normalizeText(text)}`;
        if (seen.has(key)) {
          count("deduped");
          if (role === "assistant" && payload.memory_citation) {
            const match = [...turns]
              .reverse()
              .find(
                (turn) =>
                  turn.role === "assistant" &&
                  turn.kind === "message" &&
                  normalizeText(turn.text) === normalizeText(text),
              );
            if (match)
              match.citation = { ...match.citation, memoryCitation: payload.memory_citation };
          }
          continue;
        }
        const turnId = `codex:${threadId}:${item.lineNumber}:${eventType}`;
        turns.push({
          id: turnId,
          sourceId: source.id,
          sessionId,
          harness: "codex",
          seq: item.lineNumber * 1_000,
          role,
          kind: "message",
          timeMs: parseTimestamp(value.timestamp),
          text,
          project,
          directory: project,
          citation: {
            threadId,
            line: item.lineNumber,
            event: true,
            ...(payload.memory_citation ? { memoryCitation: payload.memory_citation } : {}),
          },
          hash: hashId([source.id, turnId, text]),
        });
        count("turn");
        remember(role, text);
        if (role === "user" && title === undefined) title = text.slice(0, 80);
      } else if (eventType === "exec_command_end") {
        const callId = stringValue(payload.call_id);
        const meta = {
          command: commandArray(payload.command),
          cwd: stringValue(payload.cwd),
          parsedCmd: payload.parsed_cmd,
          exitCode: numberValue(payload.exit_code),
        };
        const turn = callId ? outputTurns.get(callId) : undefined;
        if (turn) {
          turn.citation = { ...turn.citation, ...meta };
        } else if (callId) {
          callMeta.set(callId, meta);
        }
        count("metadata");
      } else if (eventType === "patch_apply_end") {
        const callId = stringValue(payload.call_id);
        const turn = callId ? outputTurns.get(callId) : undefined;
        if (turn) {
          turn.citation = { ...turn.citation, success: payload.success === true };
        } else if (callId && callTools.has(callId)) {
          callMeta.set(callId, { success: payload.success === true });
        } else {
          const text = stringValue(payload.stdout) ?? stringValue(payload.stderr) ?? "apply_patch";
          const turnId = `codex:${threadId}:${item.lineNumber}:patch`;
          turns.push({
            id: turnId,
            sourceId: source.id,
            sessionId,
            harness: "codex",
            seq: item.lineNumber * 1_000,
            role: "tool",
            kind: "tool-output",
            toolName: "apply_patch",
            timeMs: parseTimestamp(value.timestamp),
            text,
            project,
            directory: project,
            citation: {
              threadId,
              line: item.lineNumber,
              ...(callId ? { callId } : {}),
              success: payload.success === true,
            },
            hash: hashId([source.id, turnId, text]),
          });
          count("turn");
        }
        count("metadata");
      } else if (eventType === "web_search_end") {
        const callId = stringValue(payload.call_id);
        const turn = callId ? outputTurns.get(callId) : undefined;
        if (turn) turn.citation = { ...turn.citation, query: stringValue(payload.query) };
        count("metadata");
      } else if (eventType === "task_started") {
        const started = numberValue(payload.started_at);
        if (started !== undefined) updateTimes(toMs(started));
        count("metadata");
      } else if (eventType === "task_complete" || eventType === "token_count") {
        count("metadata");
      } else {
        count(`unknown:event_msg:${eventType}`);
      }
    } else if (type === "compacted" || type === "context_compacted") {
      const text =
        stringValue(payload.summary) ?? stringValue(payload.message) ?? stringValue(payload.text);
      if (text) {
        const turnId = `codex:${threadId}:${item.lineNumber}:compaction`;
        turns.push({
          id: turnId,
          sourceId: source.id,
          sessionId,
          harness: "codex",
          seq: item.lineNumber * 1_000,
          role: "system",
          kind: "summary",
          timeMs: parseTimestamp(value.timestamp),
          text,
          project,
          directory: project,
          citation: { threadId, line: item.lineNumber },
          hash: hashId([source.id, turnId, text]),
        });
        count("turn");
      } else {
        count("metadata");
      }
    } else {
      count(`unknown:${type}`);
    }

    if (turns.length >= BATCH_TURNS) {
      yield emit();
      turns = [];
    }
  }

  yield emit();
}

/** Creates a read-only Codex transcript adapter for a Codex root. */
export function createCodexTranscriptAdapter(options: { root: string }): Adapter {
  return {
    id: "codex-jsonl",
    discover: () => discoverCodexTranscripts(options.root),
    parse: (source, signal) => parseCodexTranscript(source, signal),
  };
}

interface ParsedDocs {
  docs: DocRow[];
  evidence: EvidenceRow[];
}

interface Section {
  title: string;
  body: string;
  line: number;
}

interface RolloutLink {
  threadId?: string;
  rolloutPath?: string;
  updatedAt?: string;
  cwd?: string;
}

interface StageRow {
  thread_id: string;
  source_updated_at: number;
  raw_memory: string;
  rollout_summary: string;
  rollout_slug: string | null;
  usage_count: number | null;
  last_usage: number | null;
  generated_at: number | null;
}

function parseTaskGroups(source: SourceRef, content: string): ParsedDocs {
  const docs: DocRow[] = [];
  const evidence: EvidenceRow[] = [];

  for (const section of splitSections(content, /^# Task Group: (.+)$/gm)) {
    const appliesTo = extractLine(section.body, "applies_to");
    const scope = extractLine(section.body, "scope");
    const cwd = appliesTo ? /cwd=([^;)\s]+)/.exec(appliesTo)?.[1] : undefined;
    const project = cwd ? normalizeProject(cwd) : undefined;
    const links = parseRolloutLinks(section.body);
    const updatedMs = maxDate(links.map((link) => link.updatedAt)) ?? source.mtimeMs;
    const id = `codex:memory-group:${hashId([section.title])}`;
    const threadIds = links.map((link) => link.threadId).filter(isString);
    const rolloutPaths = links.map((link) => link.rolloutPath).filter(isString);

    docs.push({
      id,
      sourceId: source.id,
      harness: "codex",
      kind: "memory-group",
      title: section.title,
      description: scope,
      body: section.body,
      project,
      sourcePath: source.path,
      sourceLine: section.line,
      updatedMs,
      citation: { appliesTo, scope, threadIds, rolloutPaths },
      hash: hashId([source.id, section.title, section.body]),
    });

    for (const link of links) {
      if (!link.threadId) continue;
      const sessionId = `codex:${link.threadId}`;
      evidence.push({
        id: hashId([id, sessionId, "", link.rolloutPath ?? "", "0"]),
        docId: id,
        sourceId: source.id,
        harness: "codex",
        sessionId,
        sourcePath: link.rolloutPath,
        label: "rollout summary",
      });
    }
  }

  return { docs, evidence };
}

function parseSummary(source: SourceRef, content: string): ParsedDocs {
  const docs = splitSections(content, /^## (.+)$/gm).map((section) => ({
    id: `codex:memory-summary:${hashId([section.title])}`,
    sourceId: source.id,
    harness: "codex",
    kind: "memory-summary",
    title: section.title,
    description: firstMeaningfulLine(section.body),
    body: section.body,
    sourcePath: source.path,
    sourceLine: section.line,
    updatedMs: source.mtimeMs,
    citation: { section: section.title },
    hash: hashId([source.id, section.title, section.body]),
  }));
  return { docs, evidence: [] };
}

function parseRawMemories(
  source: SourceRef,
  content: string,
  sqliteThreads?: Map<string, number>,
): ParsedDocs {
  const docs: DocRow[] = [];
  const evidence: EvidenceRow[] = [];

  for (const section of splitSections(content, /^## Thread `([^`]+)`$/gm)) {
    const threadId = section.title;
    if (sqliteThreads?.has(threadId)) continue;
    const cwd = extractLine(section.body, "cwd");
    const rolloutPath = extractLine(section.body, "rollout_path");
    const updatedAt = extractLine(section.body, "updated_at");
    const keywords = extractLine(section.body, "keywords");
    const description = extractLine(section.body, "description");
    const project = cwd ? normalizeProject(cwd) : undefined;
    const id = `codex:thread:${threadId}:raw`;

    docs.push({
      id,
      sourceId: source.id,
      harness: "codex",
      kind: "memory-thread",
      title: `Thread ${threadId}`,
      description,
      body: section.body,
      project,
      sourcePath: source.path,
      sourceLine: section.line,
      updatedMs: parseDate(updatedAt) ?? source.mtimeMs,
      citation: { threadId, keywords, rolloutPath },
      hash: hashId([source.id, threadId, section.body]),
    });

    const sessionId = `codex:${threadId}`;
    evidence.push({
      id: hashId([id, sessionId, "", rolloutPath ?? "", "0"]),
      docId: id,
      sourceId: source.id,
      harness: "codex",
      sessionId,
      sourcePath: rolloutPath,
      label: "raw rollout",
    });
  }

  return { docs, evidence };
}

function parseRolloutSummary(
  source: SourceRef,
  content: string,
  sqliteThreads?: Map<string, number>,
): ParsedDocs {
  const header = parseHeader(content);
  const threadId = header.values.thread_id ?? basename(source.path, ".md");
  if (sqliteThreads?.has(threadId)) return { docs: [], evidence: [] };
  const rolloutPath = header.values.rollout_path;
  const project = header.values.cwd ? normalizeProject(header.values.cwd) : undefined;
  const id = `codex:thread:${threadId}:summary`;

  const doc: DocRow = {
    id,
    sourceId: source.id,
    harness: "codex",
    kind: "rollout-summary",
    title: firstHeading(content) ?? `Rollout ${threadId}`,
    description: extractLine(content, "Rollout context"),
    body: content,
    project,
    sourcePath: source.path,
    sourceLine: 1,
    updatedMs: parseDate(header.values.updated_at) ?? source.mtimeMs,
    citation: {
      threadId,
      rolloutPath,
      gitBranch: header.values.git_branch,
    },
    hash: hashId([source.id, content]),
  };

  const sessionId = `codex:${threadId}`;
  return {
    docs: [doc],
    evidence: [
      {
        id: hashId([id, sessionId, "", rolloutPath ?? "", "0"]),
        docId: id,
        sourceId: source.id,
        harness: "codex",
        sessionId,
        sourcePath: rolloutPath,
        label: "raw rollout",
      },
    ],
  };
}

function parseExtension(source: SourceRef, content: string): ParsedDocs {
  const relativePath = source.path.split(`${sep}extensions${sep}`)[1] ?? basename(source.path);
  const doc: DocRow = {
    id: `codex:memory-extension:${hashId([relativePath])}`,
    sourceId: source.id,
    harness: "codex",
    kind: "memory-extension",
    title: firstHeading(content) ?? basename(source.path, ".md"),
    description: firstMeaningfulLine(content),
    body: content,
    sourcePath: source.path,
    sourceLine: 1,
    updatedMs: source.mtimeMs,
    citation: { extension: relativePath },
    hash: hashId([source.id, content]),
  };
  return { docs: [doc], evidence: [] };
}

async function* parseCodexSqlite(
  source: SourceRef,
  signal?: AbortSignal,
): AsyncGenerator<ParseBatch> {
  const opened = await openSqliteReadOnly(source.path);
  if (!opened.ok) throw new Error(opened.reason);

  try {
    const rows = opened.db.all<StageRow>(
      `SELECT thread_id, source_updated_at, raw_memory, rollout_summary,
        rollout_slug, usage_count, last_usage, generated_at
       FROM stage1_outputs`,
    );
    const docs: DocRow[] = [];
    const evidence: EvidenceRow[] = [];
    let tooLarge = 0;

    for (const row of rows) {
      if (signal?.aborted) return;
      const raw = row.raw_memory ?? "";
      const summary = row.rollout_summary ?? "";
      if (raw.length > MAX_MEMORY_BYTES || summary.length > MAX_MEMORY_BYTES) {
        tooLarge += 1;
        continue;
      }

      const generatedMs = toMs(row.generated_at ?? row.source_updated_at);
      const project = parseCwd(raw) ?? parseCwd(summary);
      const rolloutPath = extractLine(raw, "rollout_path");
      const citation = {
        threadId: row.thread_id,
        usageCount: row.usage_count,
        lastUsage: row.last_usage,
        sourceUpdatedAt: row.source_updated_at,
        rolloutSlug: row.rollout_slug,
      };
      const rawId = `codex:thread:${row.thread_id}:raw`;
      const summaryId = `codex:thread:${row.thread_id}:summary`;

      docs.push({
        id: rawId,
        sourceId: source.id,
        harness: "codex",
        kind: "memory-thread",
        title: `Thread ${row.thread_id}`,
        description: extractLine(raw, "description"),
        body: raw,
        project,
        sourcePath: source.path,
        sourceLine: 1,
        updatedMs: generatedMs,
        citation,
        hash: hashId([source.id, rawId, raw]),
      });
      docs.push({
        id: summaryId,
        sourceId: source.id,
        harness: "codex",
        kind: "rollout-summary",
        title: row.rollout_slug ?? firstHeading(summary) ?? `Thread ${row.thread_id}`,
        description: firstMeaningfulLine(summary),
        body: summary,
        project,
        sourcePath: source.path,
        sourceLine: 1,
        updatedMs: generatedMs,
        citation,
        hash: hashId([source.id, summaryId, summary]),
      });

      for (const docId of [rawId, summaryId]) {
        const sessionId = `codex:${row.thread_id}`;
        evidence.push({
          id: hashId([docId, sessionId, "", rolloutPath ?? "", "0"]),
          docId,
          sourceId: source.id,
          harness: "codex",
          sessionId,
          sourcePath: rolloutPath,
          label: "thread",
        });
      }
    }

    const maxGeneratedAt = rows.reduce((max, row) => Math.max(max, row.generated_at ?? 0), 0);
    yield {
      sourceId: source.id,
      sessions: [],
      turns: [],
      docs,
      evidence,
      checkpoint: { maxGeneratedAt },
      stats: { rows: rows.length, docs: docs.length, evidence: evidence.length, tooLarge },
    };
  } finally {
    opened.db.close();
  }
}

async function readSqliteThreads(path: string): Promise<Map<string, number>> {
  const opened = await openSqliteReadOnly(path);
  if (!opened.ok) return new Map();
  try {
    const rows = opened.db.all<{ thread_id: string; source_updated_at: number }>(
      "SELECT thread_id, source_updated_at FROM stage1_outputs",
    );
    return new Map(rows.map((row) => [row.thread_id, Number(row.source_updated_at)]));
  } catch {
    return new Map();
  } finally {
    opened.db.close();
  }
}

async function readHeader(path: string): Promise<Record<string, string>> {
  const content = await readFile(path, "utf8").catch(() => "");
  return parseHeader(content).values;
}

function parseHeader(content: string): { values: Record<string, string>; bodyStart: number } {
  const lines = content.split("\n");
  const values: Record<string, string> = {};
  let index = 0;
  for (; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "" || line.startsWith("#")) break;
    const field = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (field?.[1]) values[field[1]] = field[2]?.trim() ?? "";
  }
  return { values, bodyStart: index };
}

function splitSections(content: string, heading: RegExp): Section[] {
  const matches = [...content.matchAll(heading)];
  return matches.map((match, index) => {
    const start = match.index ?? 0;
    const next = matches[index + 1]?.index ?? content.length;
    const title = match[1]?.trim() ?? "";
    return {
      title,
      body: content.slice(start + match[0].length, next).trim(),
      line: lineAt(content, start),
    };
  });
}

function parseRolloutLinks(body: string): RolloutLink[] {
  const links: RolloutLink[] = [];
  const pattern = /^\s*-\s+(rollout_summaries\/[^)\s]+\.md)\s*\(([^)]*)\)/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const fields = new Map<string, string>();
    for (const part of (match[2] ?? "").split(",")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;
      fields.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
    }
    links.push({
      threadId: fields.get("thread_id"),
      rolloutPath: fields.get("rollout_path"),
      updatedAt: fields.get("updated_at"),
      cwd: fields.get("cwd"),
    });
  }
  return links;
}

function parseCwd(text: string): string | undefined {
  const direct = extractLine(text, "cwd");
  if (direct) return normalizeProject(direct);
  const inline = /cwd=([^;)\s]+)/.exec(text)?.[1];
  return inline ? normalizeProject(inline) : undefined;
}

function extractLine(text: string, key: string): string | undefined {
  const pattern = new RegExp(`^${escapeRegExp(key)}:\\s*(.+)$`, "m");
  const value = pattern.exec(text)?.[1]?.trim();
  return value || undefined;
}

function firstHeading(text: string): string | undefined {
  return /^#\s+(.+)$/m.exec(text)?.[1]?.trim();
}

function firstMeaningfulLine(text: string): string | undefined {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    if (/^[A-Za-z0-9_-]+:\s/.test(trimmed)) continue;
    return trimmed.length > 200 ? `${trimmed.slice(0, 200)}...` : trimmed;
  }
  return undefined;
}

function lineAt(content: string, index: number): number {
  return content.slice(0, index).split("\n").length;
}

function parseDate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function maxDate(values: Array<string | undefined>): number | undefined {
  let max: number | undefined;
  for (const value of values) {
    const parsed = parseDate(value);
    if (parsed !== undefined && (max === undefined || parsed > max)) max = parsed;
  }
  return max;
}

function toMs(value: number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return value < 1_000_000_000_000 ? value * 1_000 : value;
}

function isString(value: string | undefined): value is string {
  return typeof value === "string" && value !== "";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function walkMarkdown(root: string, skipped: SkippedSource[]): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const paths: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) {
      skipped.push({ path, reason: "symlink" });
      continue;
    }
    if (entry.isDirectory()) {
      paths.push(...(await walkMarkdown(path, skipped)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      paths.push(path);
    }
  }
  return paths;
}

async function walkJsonl(root: string, skipped: SkippedSource[]): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const paths: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) {
      skipped.push({ path, reason: "symlink" });
      continue;
    }
    if (entry.isDirectory()) {
      paths.push(...(await walkJsonl(path, skipped)));
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      paths.push(path);
    }
  }
  return paths;
}

function fallbackThreadId(path: string): string {
  const match = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(
    basename(path),
  );
  return match?.[0] ?? basename(path, ".jsonl");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function joinText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() !== "" ? value : undefined;
  if (!Array.isArray(value)) return undefined;
  const parts = value
    .map((item) => {
      if (typeof item === "string") return item;
      return stringValue(asRecord(item).text) ?? "";
    })
    .filter((part) => part !== "");
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function textValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return joinText(value);
  if (value !== null && typeof value === "object") {
    const record = asRecord(value);
    return stringValue(record.text) ?? stringValue(record.output);
  }
  return value == null ? undefined : String(value);
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function commandArray(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  if (typeof value === "string" && value.trim() !== "") return [value];
  return undefined;
}
