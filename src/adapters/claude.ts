import { createReadStream } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { hashId } from "../bounded";
import { normalizeProject } from "../paths";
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
const MAX_PAGE_IDS = 500;
const BATCH_TURNS = 200;

/**
 * Discovers Claude Code's per-project auto-memory files under
 * `<root>/projects/<slug>/memory/`.
 */
export async function discoverClaudeMemory(root: string): Promise<Discovery> {
  const projectsRoot = join(root, "projects");
  const projects = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
  const sources: SourceRef[] = [];
  const skipped: SkippedSource[] = [];

  for (const project of projects) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const memoryDir = join(projectsRoot, project.name, "memory");
    for (const path of await walkClaudeMemoryFiles(memoryDir, skipped)) {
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
      sources.push({
        id: `claude-memory:${project.name}:${relative(memoryDir, path).split(sep).join("/")}`,
        harness: "claude",
        kind: "claude-memory",
        path,
        mtimeMs: info.mtimeMs,
        size: info.size,
        checkpoint: {},
      });
    }
  }

  return {
    sources: sources.sort((left, right) => left.path.localeCompare(right.path)),
    skipped,
  };
}

/**
 * Parses one Claude memory file into a document. The index file also records
 * the page IDs it links to; a page with `originSessionId` emits evidence.
 */
export async function* parseClaudeMemory(
  source: SourceRef,
  signal?: AbortSignal,
): AsyncGenerator<ParseBatch> {
  if (signal?.aborted) return;
  if (source.size > MAX_MEMORY_BYTES) {
    throw new Error(`Claude memory file exceeds ${MAX_MEMORY_BYTES} bytes: ${source.path}`);
  }

  const content = await readFile(source.path, "utf8");
  const layout = claudeMemoryLayout(source.path);
  const memoryDir = layout.memoryDir;
  const projectDir = layout.projectDir;
  const slug = layout.slug;
  const project = await readProjectCwd(projectDir);
  const parsed = parseFrontmatter(content);
  const metadata = asRecord(parsed.data.metadata);
  const isIndex = basename(source.path) === "MEMORY.md";
  const relativePath = relative(memoryDir, source.path).split(sep).join("/");
  const id = `doc:claude:${slug}:${relativePath}`;
  const originSessionId = stringValue(metadata.originSessionId);
  const citation: Record<string, unknown> = {
    projectSlug: slug,
    type: stringValue(metadata.type),
    modified: stringValue(metadata.modified),
    ...(originSessionId ? { originSessionId } : {}),
  };
  if (isIndex) {
    const pageIDs = extractPageIDs(parsed.body, slug);
    citation.pageIDs = pageIDs.slice(0, MAX_PAGE_IDS);
    if (pageIDs.length > MAX_PAGE_IDS) {
      citation.pageIDsOmitted = pageIDs.length - MAX_PAGE_IDS;
    }
  }

  const doc: DocRow = {
    id,
    sourceId: source.id,
    harness: "claude",
    kind: isIndex ? "memory-index" : "memory-page",
    title: isIndex
      ? "Memory index"
      : (stringValue(parsed.data.name) ?? basename(source.path, ".md")),
    description: stringValue(parsed.data.description),
    body: parsed.body.trim(),
    project,
    sourcePath: source.path,
    sourceLine: 1,
    updatedMs: parseDate(metadata.modified) ?? source.mtimeMs,
    citation,
    hash: hashId([source.id, content]),
  };

  const evidence: EvidenceRow[] = [];
  if (!isIndex && originSessionId) {
    const sessionId = `claude:${originSessionId}`;
    evidence.push({
      id: hashId([id, sessionId, "", source.path, "1"]),
      docId: id,
      sourceId: source.id,
      harness: "claude",
      sessionId,
      sourcePath: source.path,
      line: 1,
      label: "origin session",
    });
  }

  yield {
    sourceId: source.id,
    sessions: [],
    turns: [],
    docs: [doc],
    evidence,
    checkpoint: {
      byteOffset: Buffer.byteLength(content, "utf8"),
      lineOffset: content.split("\n").length,
    },
    stats: { docs: 1, evidence: evidence.length },
  };
}

/** Creates a read-only Claude memory adapter for a Claude root. */
export function createClaudeMemoryAdapter(options: { root: string }): Adapter {
  return {
    id: "claude-memory",
    discover: () => discoverClaudeMemory(options.root),
    parse: (source, signal) => parseClaudeMemory(source, signal),
  };
}

/** Discovers top-level and subagent Claude Code JSONL transcripts. */
export async function discoverClaudeTranscripts(root: string): Promise<Discovery> {
  const projectsRoot = join(root, "projects");
  const projects = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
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
      id: `claude-jsonl:${relative(projectsRoot, path).split(sep).join("/")}`,
      harness: "claude",
      kind: "claude-jsonl",
      path,
      mtimeMs: info.mtimeMs,
      size: info.size,
      checkpoint: {},
    });
  };

  for (const project of projects) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const projectDir = join(projectsRoot, project.name);
    const entries = await readdir(projectDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(".jsonl")) {
        await add(join(projectDir, entry.name));
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        const subagents = join(projectDir, entry.name, "subagents");
        const files = await readdir(subagents, { withFileTypes: true }).catch(() => []);
        for (const file of files) {
          if (file.isFile() && !file.isSymbolicLink() && file.name.endsWith(".jsonl")) {
            await add(join(subagents, file.name));
          }
        }
      }
    }
  }

  return {
    sources: sources.sort((left, right) => left.path.localeCompare(right.path)),
    skipped,
  };
}

/**
 * Parses a Claude Code JSONL transcript incrementally. Only complete lines are
 * consumed; the trailing partial line stays for the next pass.
 */
export async function* parseClaudeTranscript(
  source: SourceRef,
  signal?: AbortSignal,
): AsyncGenerator<ParseBatch> {
  const parentDir = dirname(source.path);
  const isSubagent = basename(parentDir) === "subagents";
  const parentSessionId = isSubagent ? basename(dirname(parentDir)) : undefined;
  const head = await readJsonlHead(source.path, 40);
  const meta = readTranscriptMeta(head);
  const externalId = meta.sessionId ?? basename(source.path, ".jsonl");
  const fullSessionId = parentSessionId
    ? `claude:${parentSessionId}:${externalId}`
    : `claude:${externalId}`;
  const parentId = parentSessionId ? `claude:${parentSessionId}` : undefined;

  const start =
    source.size < (source.checkpoint.byteOffset ?? 0) ? 0 : (source.checkpoint.byteOffset ?? 0);
  const startLine = start === 0 ? 0 : (source.checkpoint.lineOffset ?? 0);
  let project = meta.cwd ? normalizeProject(meta.cwd) : undefined;
  let title: string | undefined;
  let createdMs: number | undefined;
  let updatedMs: number | undefined;
  let lastByteOffset = start;
  let lastLineNumber = startLine;
  let turns: TurnRow[] = [];
  let stats: Record<string, number> = {};
  const toolNames = new Map<string, string>();

  const count = (key: string) => {
    stats[key] = (stats[key] ?? 0) + 1;
  };
  const takeStats = () => {
    const value = stats;
    stats = {};
    return value;
  };
  const session = (): SessionRow => ({
    id: fullSessionId,
    sourceId: source.id,
    harness: "claude",
    externalId,
    parentId,
    project,
    directory: project,
    title: title ?? `Claude session ${externalId.slice(0, 8)}`,
    createdMs,
    updatedMs,
    metadata: {
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(meta.gitBranch ? { gitBranch: meta.gitBranch } : {}),
      ...(meta.version ? { version: meta.version } : {}),
      ...(meta.agent ? { agent: meta.agent } : {}),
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
  const pushSystemTurn = (kind: string, text: string) => {
    const turnId = `${fullSessionId}:${kind}-${lastLineNumber}`;
    turns.push({
      id: turnId,
      sourceId: source.id,
      sessionId: fullSessionId,
      harness: "claude",
      seq: lastLineNumber * 1_000,
      role: "system",
      kind,
      timeMs: updatedMs,
      text,
      project,
      directory: project,
      citation: { sessionId: externalId, line: lastLineNumber },
      hash: hashId([source.id, turnId, text]),
    });
    count("turn");
  };

  for await (const item of readJsonlLines(source.path, start, startLine, MAX_LINE_BYTES)) {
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
    if (typeof value.cwd === "string") project = normalizeProject(value.cwd);
    const timestamp = parseDate(value.timestamp);
    if (timestamp !== undefined) {
      createdMs = createdMs === undefined ? timestamp : Math.min(createdMs, timestamp);
      updatedMs = updatedMs === undefined ? timestamp : Math.max(updatedMs, timestamp);
    }

    const type = stringValue(value.type) ?? "unknown";
    if (type === "user" || type === "assistant") {
      const role = type === "assistant" ? "assistant" : "user";
      const message = asRecord(value.message);
      const content = message.content;
      const blocks: unknown[] = Array.isArray(content)
        ? content
        : typeof content === "string"
          ? [{ type: "text", text: content }]
          : [];

      for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
        const block = asRecord(blocks[blockIndex]);
        const blockType = stringValue(block.type) ?? "unknown";
        let text: string | undefined;
        let kind = "message";
        let turnRole: string = role;
        let toolName: string | undefined;
        let toolUseId: string | undefined;

        if (blockType === "text") {
          text = stringValue(block.text);
        } else if (blockType === "thinking") {
          text = stringValue(block.thinking) ?? stringValue(block.text);
          kind = "reasoning";
        } else if (blockType === "tool_use") {
          toolName = stringValue(block.name);
          toolUseId = stringValue(block.id);
          text = toolName ? `${toolName}\n${stringify(block.input)}` : undefined;
          kind = "tool";
          if (toolUseId && toolName) toolNames.set(toolUseId, toolName);
        } else if (blockType === "tool_result") {
          toolUseId = stringValue(block.tool_use_id);
          toolName = toolUseId ? toolNames.get(toolUseId) : undefined;
          text = blockText(block.content);
          kind = "tool-output";
          turnRole = "tool";
        } else if (blockType === "image") {
          text = "[image]";
          kind = "attachment";
        } else {
          count(`unknown:block:${blockType}`);
          continue;
        }

        if (text === undefined || (text.trim() === "" && kind !== "attachment")) continue;
        const uuid = stringValue(value.uuid);
        const turnId = `${fullSessionId}:${uuid ?? `line-${item.lineNumber}-${blockIndex}`}`;
        turns.push({
          id: turnId,
          sourceId: source.id,
          sessionId: fullSessionId,
          harness: "claude",
          seq: item.lineNumber * 1_000 + blockIndex,
          role: turnRole,
          kind,
          toolName,
          timeMs: timestamp,
          text,
          project,
          directory: project,
          citation: {
            sessionId: externalId,
            uuid,
            parentUuid: stringValue(value.parentUuid),
            cwd: project,
            gitBranch: stringValue(value.gitBranch),
            origin: stringValue(asRecord(value.origin).kind),
            promptSource: stringValue(value.promptSource),
            isSidechain: value.isSidechain === true,
            line: item.lineNumber,
            ...(toolUseId ? { toolUseId } : {}),
          },
          hash: hashId([source.id, turnId, text]),
        });
        count("turn");
        if (turnRole === "user" && kind === "message" && title === undefined) {
          title = text.slice(0, 80);
        }
      }
    } else if (type === "summary") {
      const text = stringValue(value.summary) ?? stringValue(value.message);
      if (text) pushSystemTurn("summary", text);
    } else if (type === "system") {
      const text = stringValue(value.content) ?? stringValue(value.message);
      if (text) pushSystemTurn("system", text);
    } else if (type === "agent-name") {
      count("skipped");
    } else if (
      type === "attachment" ||
      type === "file-history-snapshot" ||
      type === "api-request" ||
      type === "api-request-blob" ||
      type === "api-request-shape" ||
      type === "mode" ||
      type === "permission-mode" ||
      type === "session-owner" ||
      type === "atis-latch" ||
      type === "last-prompt" ||
      type === "cost-state" ||
      type === "custom-title"
    ) {
      count("skipped");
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

/** Creates a read-only Claude transcript adapter for a Claude root. */
export function createClaudeTranscriptAdapter(options: { root: string }): Adapter {
  return {
    id: "claude-jsonl",
    discover: () => discoverClaudeTranscripts(options.root),
    parse: (source, signal) => parseClaudeTranscript(source, signal),
  };
}

interface TranscriptMeta {
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  version?: string;
  agent?: string;
}

function readTranscriptMeta(records: Record<string, unknown>[]): TranscriptMeta {
  const meta: TranscriptMeta = {};
  for (const record of records) {
    for (const key of ["sessionId", "cwd", "gitBranch", "version"] as const) {
      if (meta[key] === undefined && typeof record[key] === "string") meta[key] = record[key];
    }
    if (meta.agent === undefined && typeof record.agentName === "string") {
      meta.agent = record.agentName;
    }
    if (meta.agent === undefined && typeof record.agent === "string") {
      meta.agent = record.agent;
    }
  }
  return meta;
}

function blockText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const parts = value
    .map((item) => {
      if (typeof item === "string") return item;
      return stringValue(asRecord(item).text) ?? "";
    })
    .filter((part) => part !== "");
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value);
  }
}

interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
}

function parseFrontmatter(content: string): Frontmatter {
  const lines = content.split("\n");
  if (lines[0]?.trim() !== "---") return { data: {}, body: content };

  const data: Record<string, unknown> = {};
  let metadata: Record<string, unknown> | undefined;
  let end = -1;

  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "---") {
      end = index;
      break;
    }
    if (line.trim() === "") continue;

    if (/^\s+/.test(line) && metadata) {
      const nested = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (nested?.[1]) metadata[nested[1]] = unquote(nested[2]?.trim() ?? "");
      continue;
    }

    metadata = undefined;
    const field = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!field?.[1]) continue;
    const key = field[1];
    const value = field[2]?.trim() ?? "";
    if (key === "metadata") {
      metadata = {};
      data.metadata = metadata;
    } else {
      data[key] = unquote(value);
    }
  }

  if (end < 0) return { data: {}, body: content };
  return { data, body: lines.slice(end + 1).join("\n") };
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function extractPageIDs(body: string, slug: string): string[] {
  const ids = new Set<string>();
  const links = /\[[^\]]*\]\(([^)\s]+\.md)\)/g;
  let match: RegExpExecArray | null;
  while ((match = links.exec(body)) !== null) {
    const link = match[1];
    if (!link || /^[a-z]+:/i.test(link) || link.startsWith("..")) continue;
    const normalized = link.replaceAll("\\", "/").replace(/^\.\//, "");
    ids.add(`doc:claude:${slug}:${normalized}`);
  }
  return [...ids];
}

function claudeMemoryLayout(path: string): {
  memoryDir: string;
  projectDir: string;
  slug: string;
} {
  const parts = path.split(sep);
  const memoryIndex = parts.lastIndexOf("memory");
  if (memoryIndex > 0) {
    const memoryDir = parts.slice(0, memoryIndex + 1).join(sep);
    const projectDir = parts.slice(0, memoryIndex).join(sep);
    return { memoryDir, projectDir, slug: basename(projectDir) };
  }
  const memoryDir = dirname(path);
  const projectDir = dirname(memoryDir);
  return { memoryDir, projectDir, slug: basename(projectDir) };
}

async function walkClaudeMemoryFiles(dir: string, skipped: SkippedSource[]): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      skipped.push({ path, reason: "symlink" });
      continue;
    }
    if (entry.isDirectory()) {
      files.push(...(await walkClaudeMemoryFiles(path, skipped)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(path);
    }
  }
  return files;
}

async function readProjectCwd(projectDir: string): Promise<string | undefined> {
  const entries = await readdir(projectDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const cwd = await firstCwd(join(projectDir, entry.name));
    if (cwd) return normalizeProject(cwd);
  }
  return undefined;
}

async function firstCwd(path: string): Promise<string | undefined> {
  const input = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let count = 0;
  try {
    for await (const line of lines) {
      count += 1;
      if (count > 200) break;
      if (!line.includes('"cwd"')) continue;
      try {
        const value = JSON.parse(line) as { cwd?: unknown };
        if (typeof value.cwd === "string") return value.cwd;
      } catch {
        // Malformed lines are skipped; the next line may still carry cwd.
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function parseDate(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}
