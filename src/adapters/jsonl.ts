import { createReadStream } from "node:fs";

/** One complete JSONL line with its resumable byte and line position. */
export interface JsonlLine {
  line: string;
  byteOffset: number;
  lineNumber: number;
  tooLarge: boolean;
}

/**
 * Reads complete JSONL lines from a byte offset. A trailing line without a
 * newline is left unconsumed so the next pass can read it once it is complete.
 */
export async function* readJsonlLines(
  path: string,
  start = 0,
  startLine = 0,
  maxLineBytes = 1024 * 1024,
): AsyncGenerator<JsonlLine> {
  const stream = createReadStream(path, { start });
  let buffer = Buffer.alloc(0);
  let byteOffset = start;
  let lineNumber = startLine;

  try {
    for await (const chunk of stream) {
      buffer = Buffer.concat([buffer, chunk as Buffer]);
      while (true) {
        const newline = buffer.indexOf(0x0a);
        if (newline < 0) break;
        const raw = buffer.subarray(0, newline);
        byteOffset += raw.length + 1;
        lineNumber += 1;
        buffer = buffer.subarray(newline + 1);
        yield {
          line: raw.toString("utf8").replace(/\r$/, ""),
          byteOffset,
          lineNumber,
          tooLarge: raw.length > maxLineBytes,
        };
      }
    }
  } finally {
    stream.destroy();
  }
}

/** Reads up to `maxLines` JSON objects from the start of a JSONL file. */
export async function readJsonlHead(
  path: string,
  maxLines = 30,
): Promise<Record<string, unknown>[]> {
  const records: Record<string, unknown>[] = [];
  for await (const item of readJsonlLines(path)) {
    if (records.length >= maxLines) break;
    if (item.tooLarge || item.line.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(item.line);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        records.push(value as Record<string, unknown>);
      }
    } catch {
      // A malformed head line should not block the rest of the file.
    }
  }
  return records;
}
