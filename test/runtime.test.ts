import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { hasFts5, openSqlite, openSqliteReadOnly } from "../src/runtime/sqlite";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "opencode-memory-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("sqlite runtime", () => {
  test("opens an in-memory database and detects FTS5", async () => {
    const opened = await openSqlite(":memory:");
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    expect(hasFts5(opened.db)).toBe(true);
    opened.db.exec("CREATE VIRTUAL TABLE t USING fts5(x)");
    opened.db.run("INSERT INTO t VALUES (?)", ["hello world"]);
    expect(opened.db.all("SELECT x FROM t WHERE t MATCH ?", ["hello"])).toEqual([
      { x: "hello world" },
    ]);
    opened.db.close();
  });

  test("read-only open rejects writes and keeps the source intact", async () => {
    const path = join(tempDir(), "source.db");
    const writer = await openSqlite(path);
    expect(writer.ok).toBe(true);
    if (!writer.ok) return;
    writer.db.exec("CREATE TABLE t (x TEXT)");
    writer.db.run("INSERT INTO t VALUES (?)", ["hello"]);
    writer.db.close();

    const opened = await openSqliteReadOnly(path);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    expect(opened.db.all("SELECT x FROM t")).toEqual([{ x: "hello" }]);
    expect(() => opened.db.run("INSERT INTO t VALUES (?)", ["nope"])).toThrow();
    opened.db.close();
  });

  test("read-only open reports a missing file", async () => {
    const opened = await openSqliteReadOnly(join(tempDir(), "missing.db"));
    expect(opened.ok).toBe(false);
  });
});
