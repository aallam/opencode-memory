import { homedir } from "node:os";
import { join } from "node:path";
import { resolveCacheDir } from "../paths";

/** Parsed arguments for the status CLI. */
export interface CliArgs {
  help: boolean;
  json: boolean;
  progress: boolean;
  storePath: string;
}

/** CLI help text. */
export const USAGE = `Usage: opencode-memory status [options]

Options:
  --store <path>  Index database path (default: ~/.cache/opencode-memory/index.db)
  --json          Print JSON
  --progress      Estimate source coverage with discovery
  -h, --help      Show this help`;

/** Parses status CLI arguments. */
export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    help: argv.includes("--help") || argv.includes("-h"),
    json: false,
    progress: false,
    storePath: join(resolveCacheDir(), "index.db"),
  };
  if (args.help) return args;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "status") continue;
    if (arg === "--json") {
      args.json = true;
    } else if (arg === "--progress") {
      args.progress = true;
    } else if (arg === "--store") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new Error("--store requires a path");
      args.storePath = expandHome(next);
      index += 1;
    } else if (arg.startsWith("--store=")) {
      const value = arg.slice("--store=".length);
      if (!value) throw new Error("--store requires a path");
      args.storePath = expandHome(value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  return args;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}
