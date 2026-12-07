import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createLogger } from "../src/log";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "opencode-memory-log-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("logger", () => {
  test("rotates at the size cap", async () => {
    const path = join(tempDir(), "recall.log");
    const logger = createLogger({ path, enabled: true, maxBytes: 20 });

    logger.info("first message");
    await logger.flush();
    logger.info("second message");
    await logger.flush();

    expect(readFileSync(`${path}.1`, "utf8")).toContain("first message");
    expect(readFileSync(path, "utf8")).toContain("second message");
  });

  test("writes nothing when disabled", async () => {
    const path = join(tempDir(), "recall.log");
    const logger = createLogger({ path, enabled: false });

    logger.info("hidden");
    await logger.flush();

    expect(() => readFileSync(path, "utf8")).toThrow();
  });
});
