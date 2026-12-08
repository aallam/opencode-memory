import { boundResult } from "../bounded";
import { sourcesInput } from "./schemas";
import { fail, ok, parseJson, rejectChildSession, type ToolDeps, type ToolResult } from "./shared";
import type { Info } from "@opencode/plugin/promise/tool";

const DESCRIPTION =
  "Report index metadata: store path, schema version, writer state, per-source checkpoints and counts. The default omits verbose checkpoints. Never returns source content.";

/** Creates the `memory_sources` tool. */
export function memorySourcesTool(deps: ToolDeps): Info {
  return {
    name: "memory_sources",
    description: DESCRIPTION,
    input: sourcesInput,
    async execute(input, context): Promise<ToolResult> {
      const child = await rejectChildSession(deps, context.sessionID);
      if (child) return child;

      try {
        const args = sourcesInput.parse(input);
        if (context.signal.aborted) throw new Error("memory read aborted");
        if (!deps.store) {
          return fail(deps.storeError ?? "memory index is unavailable");
        }
        const store = deps.store;
        const counts = {
          turns: countBySource(store, "turns"),
          docs: countBySource(store, "docs"),
          evidence: countBySource(store, "doc_evidence"),
        };
        const sources = store.listSources().map((source) => ({
          id: source.id,
          harness: source.harness,
          kind: source.kind,
          path: source.path,
          ...(source.lastIndexedMs ? { lastIndexedAt: source.lastIndexedMs } : {}),
          turns: counts.turns.get(source.id) ?? 0,
          docs: counts.docs.get(source.id) ?? 0,
          evidence: counts.evidence.get(source.id) ?? 0,
          ...(source.error ? { error: source.error } : {}),
          stats: source.stats ?? {},
          ...(args.verbose
            ? {
                mtime: source.mtimeMs ?? null,
                size: source.size ?? null,
                byteOffset: source.byteOffset ?? null,
                lineOffset: source.lineOffset ?? null,
              }
            : {}),
        }));
        const lease = store.db.get<{ owner: string; pid: number; expires_ms: number }>(
          "SELECT owner, pid, expires_ms FROM writer_lease WHERE id = 1",
        );
        const writer = deps.writer?.status();
        const lastScanAt =
          writer?.lastScanAt ?? numberMeta(store.getMeta("last_scan_at")) ?? undefined;
        const indexStatus = deps.index?.() ?? {
          ready: store.getMeta("last_scan_at") !== undefined,
          indexing: false,
        };
        const index = {
          ...indexStatus,
          ...((indexStatus.lastScanAt ?? lastScanAt)
            ? { lastScanAt: indexStatus.lastScanAt ?? lastScanAt }
            : {}),
        };
        const skipped = parseJson<{ path: string; reason: string }[]>(
          store.getMeta("last_scan_skipped"),
          [],
        );
        const payload: Record<string, unknown> = {
          storePath: store.path,
          schemaVersion: store.schemaVersion,
          fts5: store.fts5,
          index,
          skipped,
          lease: lease
            ? {
                owner: lease.owner,
                pid: lease.pid,
                expiresAt: lease.expires_ms,
                active: lease.expires_ms > Date.now(),
              }
            : null,
          counts: {
            sources: sources.length,
            turns: sum(counts.turns),
            docs: sum(counts.docs),
            evidence: sum(counts.evidence),
            sessions:
              store.db.get<{ count: number }>("SELECT count(*) AS count FROM sessions")?.count ?? 0,
          },
          sources,
        };
        const bound = boundResult(payload);
        if (!bound.trimmed) return ok(payload);
        const parsed = parseJson<Record<string, unknown> | undefined>(bound.content, undefined);
        return ok(
          parsed ? { ...parsed, trimmed: true } : { ...payload, sources: [], trimmed: true },
        );
      } catch (error) {
        return fail(error);
      }
    },
  };
}

function countBySource(
  store: NonNullable<ToolDeps["store"]>,
  table: "turns" | "docs" | "doc_evidence",
): Map<string, number> {
  const rows = store.db.all<{ source_id: string; count: number }>(
    `SELECT source_id, count(*) AS count FROM ${table} GROUP BY source_id`,
  );
  return new Map(rows.map((row) => [row.source_id, row.count]));
}

function sum(values: Map<string, number>): number {
  return [...values.values()].reduce((total, value) => total + value, 0);
}

function numberMeta(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
