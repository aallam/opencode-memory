import { dirname } from "node:path";
import type { Options } from "../options";
import { resolveOpencodeDb } from "../paths";
import { createClaudeMemoryAdapter, createClaudeTranscriptAdapter } from "./claude";
import { createCodexMemoryAdapter, createCodexTranscriptAdapter } from "./codex";
import { createInstructionsAdapter } from "./instructions";
import { createOpencodeAdapter } from "./opencode";
import type { Adapter } from "./types";

/** Builds the standard adapter set from plugin options and project roots. */
export function createDefaultAdapters(options: Options, projectRoots: string[]): Adapter[] {
  return [
    createOpencodeAdapter({
      dbPath: resolveOpencodeDb({ opencodeDbPath: options.opencodeDbPath }),
    }),
    createClaudeMemoryAdapter({ root: options.claudeRoot }),
    createClaudeTranscriptAdapter({ root: options.claudeRoot }),
    createCodexMemoryAdapter({ root: options.codexRoot }),
    createCodexTranscriptAdapter({ root: options.codexRoot }),
    createInstructionsAdapter({
      home: dirname(options.claudeRoot),
      projectRoots,
    }),
  ];
}
