import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

interface PackageJson {
  name: string;
  exports: Record<string, unknown>;
  files: string[];
}

const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as PackageJson;

describe("package metadata", () => {
  test("exports only the v2 root entry", () => {
    expect(pkg.name).toBe("opencode-memory");
    expect(Object.keys(pkg.exports)).toEqual(["."]);
    expect(pkg.exports["./server"]).toBeUndefined();
  });

  test("publishes only built output", () => {
    expect(pkg.files).toEqual(["dist"]);
    expect(pkg.files).not.toContain("src");
    expect(pkg.files).not.toContain("test");
  });
});
