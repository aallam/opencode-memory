import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

interface PackageJson {
  name: string;
  version: string;
  exports: Record<string, unknown>;
  files: string[];
  bin?: Record<string, string>;
  publishConfig?: { access?: string };
  repository?: { type?: string; url?: string };
}

const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as PackageJson;

describe("package metadata", () => {
  test("uses the public scoped package name", () => {
    expect(pkg.name).toBe("@aallam/opencode-memory");
    expect(pkg.version).not.toBe("0.0.0");
    expect(pkg.publishConfig?.access).toBe("public");
    expect(pkg.repository?.url).toBe("git+https://github.com/aallam/opencode-memory.git");
  });

  test("exports only the v2 root entry", () => {
    expect(Object.keys(pkg.exports)).toEqual(["."]);
    expect(pkg.exports["./server"]).toBeUndefined();
    expect(pkg.bin?.["opencode-memory"]).toBe("./dist/cli.js");
  });

  test("publishes only built output", () => {
    expect(pkg.files).toEqual(["dist"]);
    expect(pkg.files).not.toContain("src");
    expect(pkg.files).not.toContain("test");
  });
});
