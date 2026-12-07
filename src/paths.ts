import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** Returns OpenCode's data directory, honoring XDG_DATA_HOME. */
export function resolveDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME;
  return xdg ? join(xdg, "opencode") : join(homedir(), ".local", "share", "opencode");
}

/** Returns this plugin's cache directory, honoring XDG_CACHE_HOME. */
export function resolveCacheDir(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  return xdg ? join(xdg, "opencode-memory") : join(homedir(), ".cache", "opencode-memory");
}

/** Optional override for the OpenCode history database. */
export interface OpencodeDbOptions {
  opencodeDbPath?: string;
}

/** Resolves opencode.db from an explicit path, OPENCODE_DB, or the data directory. */
export function resolveOpencodeDb(options: OpencodeDbOptions = {}): string {
  if (options.opencodeDbPath) return options.opencodeDbPath;
  if (process.env.OPENCODE_DB) return process.env.OPENCODE_DB;
  return join(resolveDataDir(), "opencode.db");
}

/** Resolves a path and removes a trailing separator, except at the root. */
export function normalizeProject(value: string): string {
  const resolved = resolve(value);
  if (resolved === sep) return resolved;
  return resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
}

/** Builds Claude Code's lossy project-directory slug for a path. */
export function claudeProjectSlug(value: string): string {
  const slug = normalizeProject(value).replace(/[\\/]/g, "-");
  return slug.startsWith("-") ? slug : `-${slug}`;
}

/** Returns true when target is root or a descendant, without prefix false positives. */
export function isWithin(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
