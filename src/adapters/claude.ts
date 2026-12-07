import { createReadStream } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { hashId } from "../bounded";
import { normalizeProject } from "../paths";
import type { Adapter, DocRow, EvidenceRow, ParseBatch, SourceRef } from "./types";

const MAX_MEMORY_BYTES = 4 * 1024 * 1024;

/**
 * Discovers Claude Code's per-project auto-memory files under
 * `<root>/projects/<slug>/memory/`.
 */
export async function discoverClaudeMemory(root: string): Promise<SourceRef[]> {
  const projectsRoot = join(root, "projects");
  const projects = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
  const sources: SourceRef[] = [];

  for (const project of projects) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const memoryDir = join(projectsRoot, project.name, "memory");
    const files = await readdir(memoryDir, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith(".md")) continue;
      const path = join(memoryDir, file.name);
      const info = await lstat(path).catch(() => undefined);
      if (!info || !info.isFile() || info.isSymbolicLink()) continue;
      sources.push({
        id: `claude-memory:${project.name}:${file.name}`,
        harness: "claude",
        kind: "claude-memory",
        path,
        mtimeMs: info.mtimeMs,
        size: info.size,
        checkpoint: {},
      });
    }
  }

  return sources.sort((left, right) => left.path.localeCompare(right.path));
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
  const memoryDir = dirname(source.path);
  const projectDir = dirname(memoryDir);
  const slug = basename(projectDir);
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
  if (isIndex) citation.pageIDs = extractPageIDs(parsed.body, slug);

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
      id: hashId([id, sessionId, "", source.path, "0"]),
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
