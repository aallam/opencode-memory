import { afterEach, describe, expect, test, vi } from "vitest";
import { claudeProjectSlug, isWithin, normalizeProject, resolveOpencodeDb } from "../src/paths";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("opencode database resolution", () => {
  test("prefers the explicit path", () => {
    vi.stubEnv("OPENCODE_DB", "/env/opencode.db");
    vi.stubEnv("XDG_DATA_HOME", "/xdg");
    expect(resolveOpencodeDb({ opencodeDbPath: "/override.db" })).toBe("/override.db");
  });

  test("prefers OPENCODE_DB over XDG_DATA_HOME", () => {
    vi.stubEnv("OPENCODE_DB", "/env/opencode.db");
    vi.stubEnv("XDG_DATA_HOME", "/xdg");
    expect(resolveOpencodeDb()).toBe("/env/opencode.db");
  });

  test("uses XDG_DATA_HOME when no override exists", () => {
    vi.stubEnv("OPENCODE_DB", "");
    vi.stubEnv("XDG_DATA_HOME", "/xdg");
    expect(resolveOpencodeDb()).toBe("/xdg/opencode/opencode.db");
  });
});

describe("project paths", () => {
  test("normalizes trailing separators", () => {
    expect(normalizeProject("/tmp/project/")).toBe("/tmp/project");
  });

  test("builds a Claude project slug", () => {
    expect(claudeProjectSlug("/Users/a/b-c")).toBe("-Users-a-b-c");
  });

  test("checks containment without prefix false positives", () => {
    expect(isWithin("/Users/a", "/Users/a")).toBe(true);
    expect(isWithin("/Users/a", "/Users/a/b")).toBe(true);
    expect(isWithin("/Users/a", "/Users/ab")).toBe(false);
    expect(isWithin("/Users/a", "/Users/b")).toBe(false);
  });
});
