import { describe, expect, test } from "vitest";
import { parseOptions } from "../src/options";

describe("plugin options", () => {
  test("uses stable defaults", () => {
    const { options, warnings } = parseOptions(undefined);
    expect(warnings).toEqual([]);
    expect(options.nudge).toBe(true);
    expect(options.primary).toBe(true);
    expect(options.global).toBe(true);
    expect(options.maxSourceBytes).toBe(32 * 1024 * 1024);
    expect(options.scanIntervalMs).toBe(30_000);
    expect(options.fullScanIntervalMs).toBe(300_000);
    expect(options.storePath.endsWith("/opencode-memory/index.db")).toBe(true);
  });

  test("accepts overrides", () => {
    const { options, warnings } = parseOptions({
      storePath: "/tmp/index.db",
      opencodeDbPath: "/tmp/opencode.db",
      nudge: false,
      primary: false,
      global: false,
      maxSourceBytes: 1_024,
      scanIntervalMs: 5_000,
    });
    expect(warnings).toEqual([]);
    expect(options.storePath).toBe("/tmp/index.db");
    expect(options.opencodeDbPath).toBe("/tmp/opencode.db");
    expect(options.nudge).toBe(false);
    expect(options.primary).toBe(false);
    expect(options.global).toBe(false);
    expect(options.maxSourceBytes).toBe(1_024);
    expect(options.scanIntervalMs).toBe(5_000);
  });

  test("warns about unknown and invalid values", () => {
    const { warnings } = parseOptions({
      nudge: "yes",
      maxSourceBytes: -1,
      unknownOption: true,
    });
    expect(warnings).toContain("nudge must be a boolean");
    expect(warnings).toContain("maxSourceBytes must be a positive integer");
    expect(warnings).toContain("unknown option: unknownOption");
  });

  test("rejects a non-object option payload", () => {
    const { warnings } = parseOptions("not an object");
    expect(warnings).toContain("options must be an object; using defaults");
  });
});
