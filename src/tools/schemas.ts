import { z } from "zod";

const harness = z.enum(["opencode", "claude", "codex", "shared", "all"]);
const layer = z.enum(["turns", "docs", "all"]);

/** Arguments for `memory_recall`. */
export const recallInput = z.object({
  query: z.string(),
  layer: layer.default("all"),
  harness: harness.default("all"),
  scope: z.enum(["project", "global", "session"]).optional(),
  project: z.string().optional(),
  directory: z.string().optional(),
  sessionID: z.string().optional(),
  match: z.enum(["smart", "literal", "regex"]).default("smart"),
  group: z.enum(["record", "session", "project"]).optional(),
  type: z.string().optional(),
  role: z.string().optional(),
  toolName: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  limit: z.number().int().min(1).max(50).default(10),
  cursor: z.string().optional(),
  excludeCurrentSession: z.boolean().optional(),
  excludeFamily: z.boolean().optional(),
  deep: z.boolean().optional(),
  sessions: z.array(z.string()).optional(),
  width: z.number().int().min(50).max(1000).optional(),
});

/** Arguments for `memory_get`. */
export const getInput = z.object({
  id: z.string().min(1),
  offset: z.number().int().min(0).default(0),
  maxChars: z.number().int().min(1000).max(40000).default(40000),
});

/** Arguments for `memory_context`. */
export const contextInput = z.object({
  sessionID: z.string().optional(),
  messageID: z.string().optional(),
  id: z.string().optional(),
  window: z.number().int().min(0).max(10).default(3),
  before: z.number().int().min(0).max(10).optional(),
  after: z.number().int().min(0).max(10).optional(),
});

/** Arguments for `memory_messages`. */
export const messagesInput = z.object({
  sessionID: z.string().optional(),
  order: z.enum(["newest", "oldest"]).default("newest"),
  limit: z.number().int().min(1).max(50).default(10),
  role: z.string().optional(),
  query: z.string().optional(),
  scan: z.number().int().min(1).max(2000).default(500),
  cursor: z.string().optional(),
});

/** Arguments for `memory_sessions`. */
export const sessionsInput = z.object({
  harness: harness.optional(),
  scope: z.enum(["project", "global"]).optional(),
  project: z.string().optional(),
  search: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  parentID: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
});

/** Arguments for `memory_sources`. */
export const sourcesInput = z.object({
  verbose: z.boolean().default(false),
});

/** Arguments for `memory_project`. */
export const projectInput = z.object({
  project: z.string().optional(),
  includeGlobal: z.boolean().default(true),
  layer: z.enum(["docs", "turns", "all"]).default("docs"),
  limit: z.number().int().min(1).max(50).default(20),
});

export type RecallInput = z.infer<typeof recallInput>;
export type GetInput = z.infer<typeof getInput>;
export type ContextInput = z.infer<typeof contextInput>;
export type MessagesInput = z.infer<typeof messagesInput>;
export type SessionsInput = z.infer<typeof sessionsInput>;
export type SourcesInput = z.infer<typeof sourcesInput>;
export type ProjectInput = z.infer<typeof projectInput>;
