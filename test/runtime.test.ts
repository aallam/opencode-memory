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
    const db = await openSqlite(":memory:");
    expect(db).not.toBeNull();
    expect(hasFts5(db!)).toBe(true);

    db!.exec("CREATE VIRTUAL TABLE t USING fts5(x)");
    db!.run("INSERT INTO t VALUES (?)", ["hello world"]);
    expect(db!.all("SELECT x FROM t WHERE t MATCH ?", ["hello"])).toEqual([{ x: "hello world" }]);
    db!.close();
  });

  test("read-only open rejects writes and keeps the source intact", async () => {
    const path = join(tempDir(), "source.db");
    const writer = await openSqlite(path);
    expect(writer).not.toBeNull();
    writer!.exec("CREATE TABLE t (x TEXT)");
    writer!.run("INSERT INTO t VALUES (?)", ["hello"]);
    writer!.close();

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
