import { watch, type FSWatcher } from "node:fs";
import type { Adapter } from "../adapters/types";
import type { Logger } from "../log";
import { runScan, type ScanOptions } from "./scan";
import type { Store } from "./store";

/** Observable state of the background writer. */
export interface WriterStatus {
  ready: boolean;
  indexing: boolean;
  processed: number;
  total: number;
  lastScanAt?: number;
  error?: string;
}

/** Writer cadence and lease settings layered over scan options. */
export interface WriterOptions extends ScanOptions {
  scanIntervalMs?: number;
  fullScanIntervalMs?: number;
  idleDelayMs?: number;
  leaseTtlMs?: number;
  owner?: string;
  watchRoots?: string[];
}

/** Background index writer shared by the plugin lifecycle. */
export interface Writer {
  start(): void;
  stop(): Promise<void>;
  status(): WriterStatus;
}

/**
 * Creates a background writer. A scan slice takes the writer lease, renews it
 * while running, and releases it between slices so another process can take over.
 */
export function createWriter(
  store: Store,
  adapters: Adapter[],
  options: WriterOptions,
  logger: Logger,
): Writer {
  const owner =
    options.owner ?? `opencode-memory:${process.pid}:${Math.random().toString(36).slice(2)}`;
  const scanIntervalMs = options.scanIntervalMs ?? 30_000;
  const fullScanIntervalMs = options.fullScanIntervalMs ?? 300_000;
  const idleDelayMs = options.idleDelayMs ?? 200;
  const leaseTtlMs = options.leaseTtlMs ?? 30_000;
  let lastFullScanAt = 0;
  const scanOptions: ScanOptions = {
    maxFiles: options.maxFiles,
    maxSourceBytes: options.maxSourceBytes,
    scanBudgetMs: options.scanBudgetMs,
    concurrency: options.concurrency,
    replaceKinds: options.replaceKinds,
    now: options.now,
  };

  let timer: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  let status: WriterStatus = { ready: false, indexing: false, processed: 0, total: 0 };
  const watchers: FSWatcher[] = [];

  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      running = tick().finally(() => {
        running = undefined;
      });
    }, delayMs);
    timer.unref?.();
  };

  const requestScan = () => {
    if (stopped || running || timer) return;
    schedule(500);
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    if (!store.acquireWriterLease(owner, leaseTtlMs)) {
      status = { ...status, indexing: false };
      schedule(scanIntervalMs);
      return;
    }

    controller = new AbortController();
    status = { ...status, indexing: true, error: undefined };
    heartbeat = setInterval(
      () => {
        if (!store.renewWriterLease(owner, leaseTtlMs)) controller?.abort();
      },
      Math.max(1_000, Math.floor(leaseTtlMs / 2)),
    );
    heartbeat.unref?.();

    try {
      const now = Date.now();
      const fullScan = lastFullScanAt === 0 || now - lastFullScanAt >= fullScanIntervalMs;
      const result = await runScan(
        store,
        adapters,
        { ...scanOptions, pruneMissing: fullScan },
        controller.signal,
      );
      if (fullScan && result.errors === 0) lastFullScanAt = now;
      status = {
        ready: true,
        indexing: !result.done,
        processed: result.processed,
        total: result.total,
        lastScanAt: Date.now(),
      };
      logger.info(`scan processed ${result.processed}/${result.total} source(s)`);
      schedule(result.done ? scanIntervalMs : idleDelayMs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`scan failed: ${message}`);
      status = {
        ready: true,
        indexing: false,
        processed: status.processed,
        total: status.total,
        error: message,
      };
      schedule(scanIntervalMs);
    } finally {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      controller = undefined;
      store.releaseWriterLease(owner);
    }
  };

  return {
    start() {
      if (running || timer) return;
      stopped = false;
      for (const root of options.watchRoots ?? []) {
        try {
          const watcher = watch(root, { recursive: true }, requestScan);
          watcher.on("error", () => undefined);
          watcher.unref();
          watchers.push(watcher);
        } catch {
          // Watching is best effort; the poll still keeps the index fresh.
        }
      }
      schedule(0);
    },

    async stop() {
      stopped = true;
      for (const watcher of watchers.splice(0)) watcher.close();
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      controller?.abort();
      if (running) await running;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      store.releaseWriterLease(owner);
    },

    status() {
      const lastScanAt = Number(store.getMeta("last_scan_at") ?? 0) || undefined;
      return { ...status, ...(lastScanAt ? { lastScanAt } : {}) };
    },
  };
}
