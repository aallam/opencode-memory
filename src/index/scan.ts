import type { Adapter, SkippedSource, SourceKind, SourceRef } from "../adapters/types";
import type { SourceRow, Store } from "./store";

/** Meta key holding the skipped-path report from the last scan. */
export const LAST_SCAN_SKIPPED_KEY = "last_scan_skipped";

/** A source paired with the adapter that can parse it. */
export interface DiscoveredSource {
  adapter: Adapter;
  source: SourceRef;
}

/** Result of asking every adapter what exists. */
export interface ScanDiscovery {
  sources: DiscoveredSource[];
  skipped: SkippedSource[];
}

/** Progress from one bounded scan slice. */
export interface ScanProgress {
  done: boolean;
  processed: number;
  total: number;
  skipped: number;
  errors: number;
}

/** Tunables for discovery and one scan slice. */
export interface ScanOptions {
  maxFiles?: number;
  maxSourceBytes?: number;
  pruneMissing?: boolean;
  scanBudgetMs?: number;
  concurrency?: number;
  replaceKinds?: ReadonlySet<SourceKind>;
  now?: () => number;
}

const DEFAULT_MAX_FILES = 10_000;
const DEFAULT_SCAN_BUDGET_MS = 2_000;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_REPLACE_KINDS = new Set<SourceKind>([
  "claude-memory",
  "codex-memory",
  "instructions",
]);

/**
 * Discovers all sources, deduplicates by source id, and reports candidates the
 * adapters skipped. Newest files are processed first so early searches are useful.
 */
export async function discoverAll(
  adapters: Adapter[],
  options: ScanOptions = {},
): Promise<ScanDiscovery> {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const byId = new Map<string, DiscoveredSource>();
  const skipped: SkippedSource[] = [];

  for (const adapter of adapters) {
    const discovery = await adapter.discover().catch(() => {
      skipped.push({ path: adapter.id, reason: "unreadable" });
      return { sources: [], skipped: [] };
    });
    skipped.push(...discovery.skipped);
    for (const source of discovery.sources) {
      const database = source.kind === "opencode-db" || source.kind === "codex-sqlite";
      if (
        !database &&
        options.maxSourceBytes !== undefined &&
        source.size > options.maxSourceBytes
      ) {
        skipped.push({ path: source.path, reason: "too-large" });
        continue;
      }
      const existing = byId.get(source.id);
      if (!existing || source.mtimeMs > existing.source.mtimeMs) {
        byId.set(source.id, { adapter, source });
      }
    }
  }

  const sorted = [...byId.values()].sort(
    (left, right) =>
      sourcePriority(left.source.kind) - sourcePriority(right.source.kind) ||
      right.source.mtimeMs - left.source.mtimeMs,
  );
  for (const entry of sorted.slice(maxFiles)) {
    skipped.push({ path: entry.source.path, reason: "too-many" });
  }

  return { sources: sorted.slice(0, maxFiles), skipped };
}

/**
 * Processes changed sources within a time budget. Each batch commits sessions,
 * turns, docs, evidence and the source checkpoint in one transaction.
 */
export async function runScan(
  store: Store,
  adapters: Adapter[],
  options: ScanOptions = {},
  signal?: AbortSignal,
): Promise<ScanProgress> {
  const now = options.now ?? Date.now;
  const started = now();
  const budget = options.scanBudgetMs ?? DEFAULT_SCAN_BUDGET_MS;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const replaceKinds = options.replaceKinds ?? DEFAULT_REPLACE_KINDS;
  const discovery = await discoverAll(adapters, options);
  const stored = new Map(store.listSources().map((row) => [row.id, row]));
  const discoveredIds = new Set(discovery.sources.map((entry) => entry.source.id));

  if (options.pruneMissing !== false) {
    for (const id of stored.keys()) {
      if (!discoveredIds.has(id)) store.deleteSource(id);
    }
  }

  const pending = discovery.sources.filter((entry) => {
    const previous = stored.get(entry.source.id);
    return (
      !previous ||
      Boolean(previous.error) ||
      previous.size !== entry.source.size ||
      (previous.mtimeMs ?? 0) !== entry.source.mtimeMs
    );
  });

  let index = 0;
  let processed = 0;
  let errors = 0;
  const worker = async () => {
    while (true) {
      if (signal?.aborted) return;
      if (index >= pending.length) return;
      if (now() - started >= budget) return;
      const entry = pending[index];
      index += 1;
      if (!entry) return;
      const result = await processSource(store, entry, stored, replaceKinds, signal);
      processed += 1;
      if (result) errors += 1;
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  store.setMeta("last_scan_at", String(now()));
  store.setMeta(LAST_SCAN_SKIPPED_KEY, JSON.stringify(discovery.skipped));
  return {
    done: index >= pending.length && !signal?.aborted,
    processed,
    total: pending.length,
    skipped: discovery.skipped.length,
    errors,
  };
}

async function processSource(
  store: Store,
  entry: DiscoveredSource,
  stored: Map<string, SourceRow>,
  replaceKinds: ReadonlySet<SourceKind>,
  signal?: AbortSignal,
): Promise<boolean> {
  const { adapter, source } = entry;
  const previous = stored.get(source.id);
  const checkpoint = previous?.checkpoint ?? {};
  const truncated =
    previous !== undefined &&
    (source.size < (checkpoint.byteOffset ?? 0) ||
      (previous.mtimeMs !== null &&
        previous.mtimeMs !== undefined &&
        source.mtimeMs < previous.mtimeMs));
  const replace = replaceKinds.has(source.kind) || truncated;
  const effectiveCheckpoint = replace ? {} : checkpoint;

  if (replace) {
    store.deleteSourceRecords(source.id);
    store.updateSourceCheckpoint(source.id, {}, {});
  }

  store.upsertSource({
    id: source.id,
    harness: source.harness,
    kind: source.kind,
    path: source.path,
    mtimeMs: source.mtimeMs,
    size: source.size,
    checkpoint: effectiveCheckpoint,
    lastIndexedMs: previous?.lastIndexedMs ?? null,
    error: previous?.error ?? null,
    stats: previous?.stats ?? {},
  });

  try {
    let batches = 0;
    for await (const batch of adapter.parse(
      { ...source, checkpoint: effectiveCheckpoint },
      signal,
    )) {
      store.transaction(() => {
        for (const session of batch.sessions) store.upsertSession(session);
        store.upsertTurns(batch.turns);
        store.upsertDocs(batch.docs);
        store.upsertEvidence(batch.evidence);
        store.updateSourceCheckpoint(source.id, batch.checkpoint, batch.stats);
      });
      batches += 1;
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (signal?.aborted) break;
    }
    if (batches === 0) store.updateSourceCheckpoint(source.id, effectiveCheckpoint, {});
    return false;
  } catch (error) {
    store.setSourceError(source.id, describeError(error));
    return true;
  }
}

function sourcePriority(kind: SourceKind): number {
  if (kind === "instructions") return 0;
  if (kind === "claude-memory" || kind === "codex-memory") return 1;
  if (kind === "opencode-db") return 2;
  return 3;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
