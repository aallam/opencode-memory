import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { hashId } from "../bounded";
import { normalizeProject } from "../paths";
import { openSqliteReadOnly } from "../runtime/sqlite";
import type { Adapter, DocRow, EvidenceRow, ParseBatch, SourceRef } from "./types";

const MAX_MEMORY_BYTES = 4 * 1024 * 1024;

/**
 * Discovers Codex memory files and the memory SQLite database. Rollout summary
 * files covered by a newer `stage1_outputs` row are skipped.
 */
export async function discoverCodexMemory(
  root: string,
  options: { sqliteThreads?: Map<string, number> } = {},
): Promise<SourceRef[]> {
  const memories = join(root, "memories");
  const sqlitePath = join(root, "memories_1.sqlite");
  const sqliteThreads = options.sqliteThreads ?? (await readSqliteThreads(sqlitePath));
  const sources: SourceRef[] = [];

  const addFile = async (path: string, kind: "codex-memory") => {
    const info = await lstat(path).catch(() => undefined);
    if (!info || !info.isFile() || info.isSymbolicLink()) return;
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
    if (!info || !info.isFile() || info.isSymbolicLink()) continue;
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
  for (const path of await walkMarkdown(extensionRoot)) {
    await addFile(path, "codex-memory");
  }

  const sqlite = await lstat(sqlitePath).catch(() => undefined);
  if (sqlite?.isFile() && !sqlite.isSymbolicLink()) {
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

  return sources.sort((left, right) => left.path.localeCompare(right.path));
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

async function walkMarkdown(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      paths.push(...(await walkMarkdown(path)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      paths.push(path);
    }
  }
  return paths;
}
