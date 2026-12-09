#!/usr/bin/env node
import { createDefaultAdapters } from "./adapters/defaults";
import { parseArgs, USAGE } from "./cli/args";
import { collectStatus, formatStatus } from "./cli/status";
import { discoverAll } from "./index/scan";
import { parseOptions } from "./options";

async function discoverSources() {
  const options = parseOptions({}).options;
  return discoverAll(createDefaultAdapters(options, [process.cwd()]), {
    maxSourceBytes: options.maxSourceBytes,
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }

  const status = await collectStatus(args.storePath, {
    progress: args.progress,
    ...(args.progress ? { discovery: discoverSources } : {}),
  });
  console.log(args.json ? JSON.stringify(status, null, 2) : formatStatus(status));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`opencode-memory: ${message}`);
  if (/unable to open database|no such table/i.test(message)) {
    console.error("Start OpenCode once to build the index, or pass --store <path>.");
  }
  process.exitCode = 1;
});
