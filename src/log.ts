import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

/** Size-capped debug logger that never throws into the plugin path. */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  flush(): Promise<void>;
}

/** Logger destination, enablement, and rotation threshold. */
export interface LoggerOptions {
  path: string;
  enabled?: boolean;
  maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 1024 * 1024;

/** Creates a logger that serializes writes and rotates one file at maxBytes. */
export function createLogger(options: LoggerOptions): Logger {
  const enabled = options.enabled ?? false;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  let queue: Promise<void> = Promise.resolve();
  let prepared = false;

  const prepare = async () => {
    if (prepared) return;
    prepared = true;
    await mkdir(dirname(options.path), { recursive: true });
  };

  const rotate = async () => {
    try {
      const info = await stat(options.path);
      if (info.size >= maxBytes) await rename(options.path, `${options.path}.1`);
    } catch {
      // The log file does not exist yet, or rotation is best effort.
    }
  };

  const write = (level: string, message: string) => {
    if (!enabled) return;
    queue = queue
      .then(async () => {
        await prepare();
        await rotate();
        await appendFile(options.path, `${new Date().toISOString()} ${level} ${message}\n`, "utf8");
      })
      .catch(() => {
        // Logging must never break the plugin.
      });
  };

  return {
    info: (message) => write("INFO", message),
    warn: (message) => write("WARN", message),
    error: (message) => write("ERROR", message),
    flush: () => queue,
  };
}
