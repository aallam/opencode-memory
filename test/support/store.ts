import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openStore,
  type DocRow,
  type EvidenceRow,
  type SessionRow,
  type Store,
  type TurnRow,
} from "../../src/index/store";

export interface Fixture {
  store: Store;
  dir: string;
  close(): Promise<void>;
}

let sequence = 0;

export async function openFixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-tools-"));
  const opened = await openStore(join(dir, "index.db"));
  if (!opened.ok) throw new Error(opened.reason);
  const store = opened.store;
  return {
    store,
    dir,
    async close() {
      try {
        store.close();
      } catch {
        // Already closed.
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export function seedSource(
  store: Store,
  input: {
    id: string;
    harness?: string;
    kind?: string;
    path?: string;
    mtimeMs?: number;
    lastIndexedMs?: number;
    stats?: Record<string, number>;
  },
): void {
  store.upsertSource({
    id: input.id,
    harness: input.harness ?? "opencode",
    kind: input.kind ?? "opencode-db",
    path: input.path ?? `/fixture/${input.id}`,
    mtimeMs: input.mtimeMs ?? 1_000,
    size: 10,
    lastIndexedMs: input.lastIndexedMs ?? 900,
    stats: input.stats ?? {},
  });
}

export function seedSession(
  store: Store,
  input: {
    id: string;
    harness?: string;
    parentId?: string;
    project?: string;
    directory?: string;
    title?: string;
    updatedMs?: number;
    turnCount?: number;
    metadata?: Record<string, unknown>;
  },
): void {
  const row: SessionRow = {
    id: input.id,
    sourceId: "seed",
    harness: input.harness ?? "opencode",
    externalId: input.id.split(":").slice(1).join(":") || input.id,
    ...(input.parentId ? { parentId: input.parentId } : {}),
    project: input.project ?? "/Users/fixture",
    directory: input.directory ?? input.project ?? "/Users/fixture",
    title: input.title ?? "Fixture session",
    createdMs: 1_000,
    updatedMs: input.updatedMs ?? 2_000,
    turnCount: input.turnCount ?? 0,
    metadata: input.metadata ?? {},
  };
  store.upsertSession(row);
}

export function seedTurn(
  store: Store,
  input: {
    id?: string;
    sessionId: string;
    text: string;
    harness?: string;
    role?: string;
    kind?: string;
    toolName?: string;
    seq?: number;
    timeMs?: number;
    project?: string;
    citation?: Record<string, unknown>;
  },
): string {
  sequence += 1;
  const id = input.id ?? `turn:${sequence}`;
  const row: TurnRow = {
    id,
    sourceId: "seed",
    sessionId: input.sessionId,
    harness: input.harness ?? "opencode",
    seq: input.seq ?? sequence,
    role: input.role ?? "user",
    kind: input.kind ?? "message",
    ...(input.toolName ? { toolName: input.toolName } : {}),
    timeMs: input.timeMs ?? Date.now(),
    text: input.text,
    project: input.project ?? "/Users/fixture",
    directory: input.project ?? "/Users/fixture",
    ...(input.citation ? { citation: input.citation } : {}),
    hash: "hash",
  };
  store.upsertTurns([row]);
  return id;
}

export function seedDoc(
  store: Store,
  input: {
    id?: string;
    sourceId?: string;
    harness?: string;
    kind?: string;
    title: string;
    description?: string;
    body: string;
    project?: string | null;
    sourcePath?: string;
    sourceLine?: number;
    updatedMs?: number;
    citation?: Record<string, unknown>;
  },
): string {
  sequence += 1;
  const id = input.id ?? `doc:${sequence}`;
  const row: DocRow = {
    id,
    sourceId: input.sourceId ?? "seed",
    harness: input.harness ?? "claude",
    kind: input.kind ?? "memory-page",
    title: input.title,
    description: input.description ?? null,
    body: input.body,
    project: input.project === undefined ? "/Users/fixture" : input.project,
    sourcePath: input.sourcePath ?? `/memory/${id}.md`,
    sourceLine: input.sourceLine ?? 1,
    updatedMs: input.updatedMs ?? Date.now(),
    ...(input.citation ? { citation: input.citation } : {}),
    hash: "hash",
  };
  store.upsertDocs([row]);
  return id;
}

export function seedEvidence(
  store: Store,
  input: {
    id?: string;
    docId: string;
    harness?: string;
    sessionId?: string;
    turnId?: string;
    sourcePath?: string;
    line?: number;
    label?: string;
  },
): string {
  sequence += 1;
  const id = input.id ?? `evidence:${sequence}`;
  const row: EvidenceRow = {
    id,
    docId: input.docId,
    sourceId: "seed",
    harness: input.harness ?? "claude",
    sessionId: input.sessionId ?? null,
    turnId: input.turnId ?? null,
    sourcePath: input.sourcePath ?? null,
    line: input.line ?? null,
    label: input.label ?? "origin session",
  };
  store.upsertEvidence([row]);
  return id;
}
