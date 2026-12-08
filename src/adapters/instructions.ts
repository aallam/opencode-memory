import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { hashId } from "../bounded";
import { normalizeProject } from "../paths";
import type { Adapter, Discovery, DocRow, ParseBatch, SkippedSource, SourceRef } from "./types";

const MAX_INSTRUCTION_BYTES = 4 * 1024 * 1024;

/**
 * Discovers global instructions and `AGENTS.md`/`CLAUDE.md` files from each
 * project root and its ancestors. Symlinks and duplicate real paths are skipped.
 */
export async function discoverInstructions(
  projectRoots: string[],
  home = homedir(),
): Promise<Discovery> {
  const candidates = new Map<string, "global" | "project">();

  const add = (path: string, scope: "global" | "project") => {
    if (!candidates.has(path)) candidates.set(path, scope);
  };

  add(join(home, "AGENTS.md"), "global");
  add(join(home, ".claude", "CLAUDE.md"), "global");
  add(join(home, ".codex", "AGENTS.md"), "global");

  const rulesDir = join(home, ".claude", "rules");
  const rules = await readdir(rulesDir, { withFileTypes: true }).catch(() => []);
  for (const rule of rules) {
    if (rule.isFile() && !rule.isSymbolicLink() && rule.name.endsWith(".md")) {
      add(join(rulesDir, rule.name), "global");
    }
  }

  for (const root of projectRoots) {
    let current = normalizeProject(root);
    while (true) {
      add(join(current, "AGENTS.md"), "project");
      add(join(current, "CLAUDE.md"), "project");
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  const seen = new Set<string>();
  const sources: SourceRef[] = [];
  const skipped: SkippedSource[] = [];
  for (const [candidate, scope] of [...candidates.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const info = await lstat(candidate).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        skipped.push({ path: candidate, reason: "unreadable" });
      }
      return undefined;
    });
    if (!info) continue;
    if (info.isSymbolicLink()) {
      skipped.push({ path: candidate, reason: "symlink" });
      continue;
    }
    if (!info.isFile()) continue;
    const resolved = await realpath(candidate).catch(() => undefined);
    if (!resolved) {
      skipped.push({ path: candidate, reason: "unreadable" });
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    sources.push({
      id: `instructions:${scope}:${hashId([resolved])}`,
      harness: "shared",
      kind: "instructions",
      path: resolved,
      mtimeMs: info.mtimeMs,
      size: info.size,
      checkpoint: {},
    });
  }

  return { sources, skipped };
}

/** Parses one instruction file into a shared instruction document. */
export async function* parseInstruction(
  source: SourceRef,
  signal?: AbortSignal,
): AsyncGenerator<ParseBatch> {
  if (signal?.aborted) return;
  if (source.size > MAX_INSTRUCTION_BYTES) {
    throw new Error(`Instruction file exceeds ${MAX_INSTRUCTION_BYTES} bytes: ${source.path}`);
  }

  const content = await readFile(source.path, "utf8");
  const isGlobal = source.id.startsWith("instructions:global:");
  const doc: DocRow = {
    id: `doc:instruction:${hashId([source.path])}`,
    sourceId: source.id,
    harness: "shared",
    kind: "instruction",
    title: firstHeading(content) ?? basename(source.path, ".md"),
    description: firstMeaningfulLine(content),
    body: content,
    project: isGlobal ? undefined : dirname(source.path),
    sourcePath: source.path,
    sourceLine: 1,
    updatedMs: source.mtimeMs,
    citation: { scope: isGlobal ? "global" : "project", realPath: source.path },
    hash: hashId([source.id, content]),
  };

  yield {
    sourceId: source.id,
    sessions: [],
    turns: [],
    docs: [doc],
    evidence: [],
    checkpoint: {
      byteOffset: Buffer.byteLength(content, "utf8"),
      lineOffset: content.split("\n").length,
    },
    stats: { docs: 1 },
  };
}

/** Creates an instruction adapter for a home directory and project roots. */
export function createInstructionsAdapter(options: {
  home: string;
  projectRoots: string[];
}): Adapter {
  return {
    id: "instructions",
    discover: () => discoverInstructions(options.projectRoots, options.home),
    parse: (source, signal) => parseInstruction(source, signal),
  };
}

function firstHeading(content: string): string | undefined {
  return /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
}

function firstMeaningfulLine(content: string): string | undefined {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    return trimmed.length > 200 ? `${trimmed.slice(0, 200)}...` : trimmed;
  }
  return undefined;
}
